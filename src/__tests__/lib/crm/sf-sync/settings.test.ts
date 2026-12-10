import { describe, expect, it } from 'vitest'
import { parseSettingsInput } from '@/lib/crm/sf-sync/settings'

const ok = { direction: 'import', objects: ['Account', 'Contact'], fieldMap: { Account: ['Name', 'Industry'], Contact: ['LastName'] }, conflictWinner: 'salesforce' }

describe('parseSettingsInput', () => {
  it('正しい入力はそのまま通す', () => {
    expect(parseSettingsInput(ok)).toEqual({ ok: true, value: ok })
  })
  it('21a は取り込みだけ。export・both は断る', () => {
    expect(parseSettingsInput({ ...ok, direction: 'export' })).toMatchObject({ ok: false })
    expect(parseSettingsInput({ ...ok, direction: 'both' })).toMatchObject({ ok: false })
  })
  it('対象は Account・Contact だけ。空・重複・別のオブジェクトは断る', () => {
    for (const objects of [[], ['Account', 'Account'], ['Lead'], 'Account', ['Account', 1]]) {
      expect(parseSettingsInput({ ...ok, objects })).toMatchObject({ ok: false })
    }
  })
  it('必須の項目（Name・LastName）が無ければ足す。重複は 1 つにする', () => {
    const r = parseSettingsInput({ ...ok, fieldMap: { Account: ['Industry', 'Industry'], Contact: [] } })
    expect(r).toMatchObject({ ok: true, value: { fieldMap: { Account: ['Industry', 'Name'], Contact: ['LastName'] } } })
  })
  it('選んでいないオブジェクトの項目は捨てる', () => {
    const r = parseSettingsInput({ ...ok, objects: ['Account'] })
    expect(r).toMatchObject({ ok: true, value: { objects: ['Account'], fieldMap: { Account: ['Name', 'Industry'] } } })
  })
  it('API 名の形でない項目名・200 超・オブジェクト以外の鍵は断る', () => {
    expect(parseSettingsInput({ ...ok, fieldMap: { Account: ['Name FROM X'] } })).toMatchObject({ ok: false })
    expect(parseSettingsInput({ ...ok, fieldMap: { Account: Array.from({ length: 201 }, (_, i) => `F${i}__c`) } })).toMatchObject({ ok: false })
    expect(parseSettingsInput({ ...ok, fieldMap: { Lead: ['Name'] } })).toMatchObject({ ok: false })
  })
  it('残す側は salesforce か taskapp。省略は salesforce', () => {
    expect(parseSettingsInput({ ...ok, conflictWinner: 'x' })).toMatchObject({ ok: false })
    const { conflictWinner: _omit, ...rest } = ok
    void _omit
    expect(parseSettingsInput(rest)).toMatchObject({ ok: true, value: { conflictWinner: 'salesforce' } })
  })
  it('オブジェクトでない本文は断る', () => {
    expect(parseSettingsInput(null)).toMatchObject({ ok: false })
    expect(parseSettingsInput('x')).toMatchObject({ ok: false })
  })
})
