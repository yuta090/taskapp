import { describe, expect, it } from 'vitest'
import type { CustomFieldDefShape } from '@/lib/crm/customFields'
import { diffObject, sumDiffs, type DiffInput, type LocalRow } from '@/lib/crm/sf-sync/diff'
import { planFields } from '@/lib/crm/sf-sync/fields'


// 18 桁の ID は末尾 3 文字に決まりがあるので、テストでは normalizeObjectSfId を通る本物の ID を使う
import { normalizeSfId } from '@/lib/crm/sf/loginHost'
import { normalizeObjectSfId } from '@/lib/crm/sf-sync/ids'
const id18 = (n: number) => {
  const raw15 = `001${String(n).padStart(12, '0')}`
  const got = normalizeObjectSfId('Account', raw15)
  if (!got) throw new Error('bad test id')
  return got
}

const plans = (names: string[], defs: CustomFieldDefShape[] = []) => planFields('Account', names, defs)

function input(over: Partial<DiffInput>): DiffInput {
  return {
    sobject: 'Account',
    plans: plans(['Name', 'Industry']),
    sfRecords: [],
    localRows: [],
    linkedLocalIds: new Set(),
    ownerMap: new Map(),
    refs: { local: new Map(), incoming: new Set() },
    sfTotal: 0,
    truncated: false,
    ...over,
  }
}

const rec = (n: number, f: Record<string, unknown> = {}) => ({ Id: id18(n), IsDeleted: false, SystemModstamp: '2026-12-01T00:00:00.000+0000', ...f })
const local = (n: number | null, f: Record<string, unknown> = {}, i = `l${n}`): LocalRow => ({ id: i, sf_id: n === null ? null : id18(n), custom_fields: {}, ...f })

describe('diffObject', () => {
  it('ローカルに無い SF の行は「作る」。内容が同じなら「同じ」', () => {
    const out = diffObject(input({ sfRecords: [rec(1, { Name: 'A社' }), rec(2, { Name: 'B社' })], localRows: [local(2, { name: 'B社', industry: null })], sfTotal: 2 }))
    expect(out).toMatchObject({ create: 1, rewrite: 0, same: 1, unmappable: 0 })
  })

  it('値が違う行は「書き換える」。つながっていない行（CSV 由来）は csvRewrite にも数える', () => {
    const out = diffObject(input({ sfRecords: [rec(1, { Name: '新' }), rec(2, { Name: 'B' })], localRows: [local(1, { name: '旧' }), local(2, { name: 'X' })], linkedLocalIds: new Set(['l2']) }))
    expect(out).toMatchObject({ rewrite: 2, csvRewrite: 1 })
  })

  it('15 桁で入っているローカルの行も 18 桁の SF の行に結ぶ', () => {
    const fifteen = id18(1).slice(0, 15)
    const out = diffObject(input({ sfRecords: [rec(1, { Name: 'A' })], localRows: [{ id: 'l1', sf_id: fifteen, name: 'A', industry: null, custom_fields: {} }] }))
    expect(out).toMatchObject({ create: 0, same: 1 })
  })

  it('15 桁と 18 桁の 2 行が同じ SF の行を指すなら、どちらにも結ばず「写せない」', () => {
    const out = diffObject(input({ sfRecords: [rec(1, { Name: 'A' })], localRows: [local(1, { name: 'A' }, 'l18'), { id: 'l15', sf_id: id18(1).slice(0, 15), name: 'A', custom_fields: {} }] }))
    expect(out).toMatchObject({ unmappable: 1, create: 0, rewrite: 0, same: 0 })
    expect(out.samples[0]).toMatchObject({ kind: 'unmappable', reason: 'ambiguous_match' })
  })

  it('ID の形が正しくない行は「写せない」。見本には元の文字列を残さず、理由だけ残す', () => {
    const bad = 'secret-not-an-id'
    const out = diffObject(input({ sfRecords: [{ Id: bad, IsDeleted: false, Name: 'A' }, rec(2, { Name: 'B' })] }))
    expect(out.unmappable).toBe(1)
    expect(out.samples[0]).toMatchObject({ kind: 'unmappable', reason: 'invalid_id', sfId: null })
    expect(JSON.stringify(out.samples)).not.toContain(bad)
  })

  it('15 桁で来た ID も、見本には検証を通った 18 桁で残す', () => {
    const fifteen = id18(7).slice(0, 15)
    const out = diffObject(input({ sfRecords: [{ Id: fifteen, IsDeleted: false, Name: 'A' }] }))
    expect(out.samples[0]).toMatchObject({ kind: 'create', sfId: id18(7) })
  })

  it('必須の Name が空・長すぎる・法人番号の形が違う行は「写せない」', () => {
    const p = plans(['Name', 'CorporateNumber__c'])
    const out = diffObject(
      input({
        plans: p,
        sfRecords: [rec(1, { Name: '' }), rec(2, { Name: 'x'.repeat(256) }), rec(3, { Name: 'C', CorporateNumber__c: '123' })],
      }),
    )
    expect(out.unmappable).toBe(3)
    expect(out.samples.map((s) => s.reason)).toEqual(['required_empty', 'too_long', 'invalid_value'])
  })

  it('削除済み（IsDeleted）の行は、結べるものだけ「削除」に数え、作らない', () => {
    const out = diffObject(input({ sfRecords: [rec(1, { IsDeleted: true, Name: 'A' }), rec(2, { IsDeleted: true, Name: 'B' })], localRows: [local(1, { name: 'A' })] }))
    expect(out).toMatchObject({ deleted: 1, create: 0, rewrite: 0, same: 0 })
  })

  it('SF の空の値は空にする（ローカルが空文字でも同じ）', () => {
    const same = diffObject(input({ sfRecords: [rec(1, { Name: 'A', Industry: null })], localRows: [local(1, { name: 'A', industry: '' })] }))
    expect(same.same).toBe(1)
    const changed = diffObject(input({ sfRecords: [rec(1, { Name: 'A', Industry: null })], localRows: [local(1, { name: 'A', industry: 'IT' })] }))
    expect(changed.rewrite).toBe(1)
    expect(changed.samples[0]).toMatchObject({ kind: 'rewrite', fields: ['Industry'] })
  })

  it('数・日時は型をそろえて比べる', () => {
    const p = plans(['Name', 'AnnualRevenue', 'ArchivedAt__c'])
    const out = diffObject(
      input({
        plans: p,
        sfRecords: [rec(1, { Name: 'A', AnnualRevenue: 1000, ArchivedAt__c: '2026-12-01T00:00:00.000+0000' })],
        localRows: [local(1, { name: 'A', annual_revenue: '1000', archived_at: '2026-12-01T00:00:00+00:00' })],
      }),
    )
    expect(out.same).toBe(1)
  })

  it('読めない数は「写せない」', () => {
    const out = diffObject(input({ plans: plans(['Name', 'AnnualRevenue']), sfRecords: [rec(1, { Name: 'A', AnnualRevenue: 'abc' })] }))
    expect(out.unmappable).toBe(1)
  })

  it('カスタム項目は定義の型で検査し、custom_fields の鍵と比べる', () => {
    const defs: CustomFieldDefShape[] = [{ api_name: 'Region__c', label: '地域', data_type: 'picklist', picklist_values: ['東', '西'], sort_order: 0 }]
    const p = plans(['Name', 'Region__c'], defs)
    const out = diffObject(
      input({
        plans: p,
        sfRecords: [rec(1, { Name: 'A', Region__c: '東' }), rec(2, { Name: 'B', Region__c: '北' }), rec(3, { Name: 'C', Region__c: '西' })],
        localRows: [local(1, { name: 'A', custom_fields: { Region__c: '東' } }), local(3, { name: 'C', custom_fields: {} })],
      }),
    )
    expect(out).toMatchObject({ same: 1, unmappable: 1, rewrite: 1, create: 0 })
    expect(out.samples.find((s) => s.kind === 'unmappable')?.reason).toBe('invalid_value')
  })

  it('担当者は SF ユーザー → TaskApp ユーザーの対応で比べ、対応が無ければ触らず数える', () => {
    const p = plans(['Name', 'OwnerId'])
    const out = diffObject(
      input({
        plans: p,
        sfRecords: [rec(1, { Name: 'A', OwnerId: '005000000000001' }), rec(2, { Name: 'B', OwnerId: '005000000000999' })],
        localRows: [local(1, { name: 'A', owner_id: 'u1' }), local(2, { name: 'B', owner_id: 'u9' })],
        ownerMap: new Map([[normalizeSfId('005000000000001', '005') ?? '', 'u1']]),
      }),
    )
    expect(out).toMatchObject({ same: 2, ownerUnmapped: 1 })
  })

  it('親取引先: 結べる行は比べ、この回で作る行は書き換え、どこにも無いものは数えて触らない', () => {
    const p = plans(['Name', 'ParentId'])
    const out = diffObject(
      input({
        plans: p,
        sfRecords: [
          rec(1, { Name: 'A', ParentId: id18(10) }),
          rec(2, { Name: 'B', ParentId: id18(11) }),
          rec(3, { Name: 'C', ParentId: id18(12) }),
        ],
        localRows: [local(1, { name: 'A', parent_id: 'p10' }), local(2, { name: 'B', parent_id: null }), local(3, { name: 'C', parent_id: null })],
        refs: { local: new Map([[id18(10), 'p10']]), incoming: new Set([id18(11)]) },
      }),
    )
    expect(out).toMatchObject({ same: 2, rewrite: 1, unresolvedRefs: 1 })
  })

  it('見本には項目名と理由だけを入れ、値（名前・メール）は入れない。最大 20 件', () => {
    const recs = Array.from({ length: 30 }, (_, i) => rec(i + 1, { Name: `個人情報${i}` }))
    const out = diffObject(input({ sfRecords: recs }))
    expect(out.create).toBe(30)
    expect(out.samples).toHaveLength(20)
    expect(JSON.stringify(out.samples)).not.toContain('個人情報')
  })

  it('総数と 2,000 行で切ったかをそのまま持つ', () => {
    const out = diffObject(input({ sfTotal: 5000, truncated: true }))
    expect(out).toMatchObject({ sfTotal: 5000, checked: 0, truncated: true })
  })
})

describe('sumDiffs', () => {
  it('オブジェクトごとの結果を足し、見本は先頭 20 件', () => {
    const a = diffObject(input({ sfRecords: [rec(1, { Name: 'A' })], sfTotal: 10, truncated: true }))
    const b = diffObject(input({ sfRecords: [rec(2, { Name: 'B' }), rec(3, { Name: 'C' })], sfTotal: 2 }))
    const sum = sumDiffs({ Account: a, Contact: b })
    expect(sum).toMatchObject({ create: 3, sfTotal: 12, checked: 3, truncated: true })
    expect(sum.samples.length).toBeLessThanOrEqual(20)
  })
})
