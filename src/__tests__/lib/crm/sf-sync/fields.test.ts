import { describe, expect, it } from 'vitest'
import type { CustomFieldDefShape } from '@/lib/crm/customFields'
import { buildFieldCatalog, canonicalizePlans, planFields, REQUIRED_FIELDS } from '@/lib/crm/sf-sync/fields'

const def = (api_name: string, data_type: CustomFieldDefShape['data_type'] = 'text'): CustomFieldDefShape => ({
  api_name,
  label: api_name,
  data_type,
  picklist_values: [],
  sort_order: 0,
})

const describeFields = (names: string[]) => names.map((name) => ({ name, label: `${name} ラベル`, type: 'string' }))

describe('planFields', () => {
  it('標準の項目は列に、OwnerId は owner、ParentId / AccountId は参照にする', () => {
    const plans = planFields('Account', ['Name', 'Industry', 'OwnerId', 'ParentId'], [])
    expect(plans.map((p) => [p.sf, p.kind, p.column])).toEqual([
      ['Name', 'column', 'name'],
      ['Industry', 'column', 'industry'],
      ['OwnerId', 'owner', 'owner_id'],
      ['ParentId', 'ref', 'parent_id'],
    ])
    expect(plans[3]).toMatchObject({ refObject: 'Account' })
    const contact = planFields('Contact', ['AccountId'], [])
    expect(contact[0]).toMatchObject({ kind: 'ref', column: 'account_id', refObject: 'Account' })
  })

  it('定義のあるカスタム項目は custom（API 名の大文字小文字は問わない）。定義の無い項目・Id・関連をたどる名前は外す', () => {
    const plans = planFields('Account', ['Region__c', 'region2__c', 'Unknown__c', 'Id', 'Parent.Name', 'SystemModstamp'], [def('Region__c'), def('Region2__c')])
    expect(plans.map((p) => [p.sf, p.kind])).toEqual([
      ['Region__c', 'custom'],
      ['region2__c', 'custom'],
    ])
    expect(plans[1]).toMatchObject({ customKey: 'Region2__c' })
  })

  it('アーカイブ日時（ArchivedAt__c）は、書き込みが受け付ける列に無いので同期の項目にしない', () => {
    expect(planFields('Account', ['Name', 'ArchivedAt__c'], []).map((p) => p.sf)).toEqual(['Name'])
  })

  it('標準の __c（NameKana__c）は標準として扱う', () => {
    const plans = planFields('Account', ['NameKana__c'], [def('NameKana__c')])
    expect(plans[0]).toMatchObject({ kind: 'column', column: 'name_kana' })
  })

  it('同じ項目を 2 回選んでも 1 つにする', () => {
    expect(planFields('Account', ['Name', 'Name'], [])).toHaveLength(1)
  })
})

describe('buildFieldCatalog', () => {
  it('SF にある項目だけを、選べる・選べないに分けて返す。必須は Name・LastName', () => {
    expect(REQUIRED_FIELDS).toEqual({ Account: ['Name'], Contact: ['LastName'] })
    const catalog = buildFieldCatalog('Account', describeFields(['Id', 'Name', 'Industry', 'Foo__c', 'Region__c', 'ParentId', 'OwnerId']), [def('Region__c')])
    const byName = Object.fromEntries(catalog.map((c) => [c.name, c]))
    expect(byName.Name).toMatchObject({ selectable: true, required: true, mapping: 'standard', defaultSelected: true })
    expect(byName.Industry).toMatchObject({ selectable: true, required: false, mapping: 'standard', defaultSelected: true })
    expect(byName.Region__c).toMatchObject({ selectable: true, mapping: 'custom', defaultSelected: true })
    expect(byName.Foo__c).toMatchObject({ selectable: false, mapping: null, defaultSelected: false })
    expect(byName.Id).toBeUndefined()
    expect(byName.ParentId).toMatchObject({ selectable: true, mapping: 'standard' })
  })

  it('アーカイブ日時（ArchivedAt__c）は SF にあっても選べない（mapping なし）', () => {
    const out = buildFieldCatalog('Account', describeFields(['Id', 'Name', 'ArchivedAt__c']), [])
    expect(out.find((f) => f.name === 'ArchivedAt__c')).toMatchObject({ selectable: false, mapping: null, defaultSelected: false })
  })

  it('日本語のラベルは SF のラベルを使い、種類（type）を返す', () => {
    const catalog = buildFieldCatalog('Contact', [{ name: 'LastName', label: '姓', type: 'string' }], [])
    expect(catalog[0]).toMatchObject({ name: 'LastName', label: '姓', type: 'string' })
  })
})

describe('canonicalizePlans（describe が返した正規の API 名にそろえる）', () => {
  it('保存の綴りが違っても、describe の名前を sf にする。順序・種類はそのまま', () => {
    const plans = planFields('Account', ['name', 'my__c'], [def('My__c')])
    const out = canonicalizePlans(plans, ['Id', 'Name', 'My__c'])
    expect(out.map((p) => [p.sf, p.kind])).toEqual([
      ['Name', 'column'],
      ['My__c', 'custom'],
    ])
  })

  it('describe に無い名前はそのまま残す（解決の可否は呼び出し側で別に確かめる）', () => {
    const plans = planFields('Account', ['Name'], [])
    expect(canonicalizePlans(plans, ['Id'])[0].sf).toBe('Name')
  })
})
