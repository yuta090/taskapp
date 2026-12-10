import { describe, expect, it } from 'vitest'
import { canonicalJson, computeFingerprint, FINGERPRINT_VERSION, type FingerprintInput } from '@/lib/crm/sf-sync/fingerprint'

const base: FingerprintInput = {
  sfOrgId: '00D000000000062EAA',
  direction: 'import',
  objects: ['Account', 'Contact'],
  fieldMap: { Account: ['Name', 'Industry'], Contact: ['LastName', 'Email'] },
  conflictWinner: 'salesforce',
}

describe('canonicalJson', () => {
  it('キーの並びに依らず同じ文字列になる（入れ子も）', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: null } })).toBe(canonicalJson({ a: { c: null, d: [1, 2] }, b: 1 }))
  })
  it('配列の並びは保つ', () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]))
  })
})

describe('computeFingerprint', () => {
  it('64 桁の 16 進で、同じ入力なら同じ値', () => {
    const fp = computeFingerprint(base)
    expect(fp).toMatch(/^[0-9a-f]{64}$/)
    expect(computeFingerprint({ ...base })).toBe(fp)
  })

  it('オブジェクト・項目の並びと重複に依らない', () => {
    const reordered: FingerprintInput = {
      ...base,
      objects: ['Contact', 'Account', 'Account'],
      fieldMap: { Contact: ['Email', 'LastName'], Account: ['Industry', 'Name', 'Name'] },
    }
    expect(computeFingerprint(reordered)).toBe(computeFingerprint(base))
  })

  it('項目を 1 つ足す・外すと変わる（標準・カスタムとも）', () => {
    const fp = computeFingerprint(base)
    expect(computeFingerprint({ ...base, fieldMap: { ...base.fieldMap, Account: ['Name', 'Industry', 'Rating'] } })).not.toBe(fp)
    expect(computeFingerprint({ ...base, fieldMap: { ...base.fieldMap, Account: ['Name'] } })).not.toBe(fp)
    expect(computeFingerprint({ ...base, fieldMap: { ...base.fieldMap, Account: ['Name', 'Industry', 'Region__c'] } })).not.toBe(fp)
  })

  it('SF の組織・向き・対象・残す側・指紋の版が変わると変わる', () => {
    const fp = computeFingerprint(base)
    expect(computeFingerprint({ ...base, sfOrgId: '00D000000000063EAA' })).not.toBe(fp)
    expect(computeFingerprint({ ...base, direction: 'both' })).not.toBe(fp)
    expect(computeFingerprint({ ...base, objects: ['Account'] })).not.toBe(fp)
    expect(computeFingerprint({ ...base, conflictWinner: 'taskapp' })).not.toBe(fp)
    expect(computeFingerprint({ ...base, version: FINGERPRINT_VERSION + 1 })).not.toBe(fp)
  })

  it('選択肢の対応・TaskApp に足す値が変わると変わる', () => {
    const fp = computeFingerprint(base)
    expect(computeFingerprint({ ...base, picklistMap: { Account: { Industry: { IT: 'it' } } } })).not.toBe(fp)
    expect(computeFingerprint({ ...base, addValues: { Account: { Industry: ['new'] } } })).not.toBe(fp)
  })

  it('選んでいないオブジェクトの項目は指紋に入れない', () => {
    const only = { ...base, objects: ['Account' as const] }
    const withContactFields = computeFingerprint({ ...only, fieldMap: { Account: ['Name', 'Industry'], Contact: ['LastName'] } })
    const without = computeFingerprint({ ...only, fieldMap: { Account: ['Name', 'Industry'] } })
    expect(withContactFields).toBe(without)
  })

  it('間隔・カーソル・状態・ユーザーの対応は指紋に入れない（余計な項目は無視する）', () => {
    const extra = {
      ...base,
      syncIntervalMinutes: 30,
      cursors: { Account: { ts: 'x' } },
      state: 'confirmed',
      userMap: { u1: '005000000000000001' },
    } as unknown as FingerprintInput
    expect(computeFingerprint(extra)).toBe(computeFingerprint(base))
  })
})
