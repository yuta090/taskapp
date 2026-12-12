import { describe, expect, it } from 'vitest'
import { SF_SCHEMAS } from '@/lib/crm/sf/schema'
import { planFields, canonicalizePlans, type FieldPlan } from '@/lib/crm/sf-sync/fields'
import { computeFingerprint } from '@/lib/crm/sf-sync/fingerprint'
import {
  buildResolvedMap,
  DB_REF_COLUMNS,
  DB_VALUE_COLUMNS,
  resolveMapAndFingerprint,
  SF_LOGIC_VERSION,
} from '@/lib/crm/sf-sync/resolvedMap'

const DEF_ID = '99999999-9999-4999-8999-999999999999'
const def = { id: DEF_ID, api_name: 'Region__c', label: '地域', data_type: 'text', picklist_values: [], sort_order: 0 }
const SF_ORG = '00D000000000062EAA'

// DB の一覧に無い列を指す計画（planFields は作らない。buildResolvedMap の守りを確かめるために手で作る）
const archivedPlan: FieldPlan = { sf: 'ArchivedAt__c', kind: 'column', column: 'archived_at', label: 'アーカイブ日時', type: 'datetime' }

const accountPlans = () => planFields('Account', ['Name', 'Industry', 'OwnerId', 'ParentId', 'Region__c'], [def as never])
const contactPlans = () => planFields('Contact', ['LastName', 'Email', 'OwnerId', 'AccountId'], [])

describe('SF_LOGIC_VERSION', () => {
  it('DB の crm_sf_logic_version() と同じ 2（上げるときは DB と一緒に）', () => {
    expect(SF_LOGIC_VERSION).toBe(2)
  })
})

describe('DB の一覧との突き合わせ', () => {
  it('DB の crm_sf_value_columns と同じ並び', () => {
    expect(DB_VALUE_COLUMNS.Account).toEqual([
      'name', 'name_kana', 'type', 'industry', 'rating', 'phone', 'website', 'account_number', 'account_source', 'corporate_number',
      'annual_revenue', 'number_of_employees', 'billing_postal_code', 'billing_state', 'billing_city', 'billing_street', 'billing_country',
      'description', 'owner_id',
    ])
    expect(DB_VALUE_COLUMNS.Contact).toEqual([
      'last_name', 'first_name', 'last_name_kana', 'first_name_kana', 'title', 'department', 'email', 'phone', 'mobile_phone',
      'lead_source', 'description', 'owner_id',
    ])
    expect(DB_REF_COLUMNS).toEqual({ Account: ['parent_id'], Contact: ['account_id'] })
  })

  it('同期で選べる標準の項目は、全部 DB の一覧に入っている（選べるのに必ず止まる項目を作らない）。アーカイブ日時は選べる項目に出さない', () => {
    for (const o of ['Account', 'Contact'] as const) {
      const names = SF_SCHEMAS[o].fields.filter((f) => f.sf !== 'Id' && !f.sf.includes('.')).map((f) => f.sf)
      const plans = planFields(o, names, [])
      expect(plans.map((p) => p.sf)).not.toContain('ArchivedAt__c')
      expect(plans.length).toBe(names.filter((n) => n !== 'ArchivedAt__c').length)
      expect(buildResolvedMap([o], { [o]: plans }).ok).toBe(true)
    }
  })
})

describe('buildResolvedMap', () => {
  it('列・参照・カスタム項目（定義 id と型つき）・SF の項目名に分ける。並びは決まった順', () => {
    const out = buildResolvedMap(['Account', 'Contact'], { Account: accountPlans(), Contact: contactPlans() })
    expect(out).toEqual({
      ok: true,
      map: {
        Account: {
          columns: ['industry', 'name', 'owner_id'],
          custom: [{ key: 'Region__c', def_id: DEF_ID, type: 'text' }],
          refs: ['parent_id'],
          sf_fields: ['Industry', 'Name', 'OwnerId', 'ParentId', 'Region__c'],
        },
        Contact: { columns: ['email', 'last_name', 'owner_id'], custom: [], refs: ['account_id'], sf_fields: ['AccountId', 'Email', 'LastName', 'OwnerId'] },
      },
    })
  })

  it('選んだ順が違っても同じ（ソート）', () => {
    const a = buildResolvedMap(['Account'], { Account: planFields('Account', ['Name', 'Industry'], []) })
    const b = buildResolvedMap(['Account'], { Account: planFields('Account', ['Industry', 'Name'], []) })
    expect(a).toEqual(b)
  })

  it('DB の一覧に無い列（アーカイブ日時）が入ったら column_unsupported', () => {
    const out = buildResolvedMap(['Account'], { Account: [...planFields('Account', ['Name'], []), archivedPlan] })
    expect(out).toEqual({ ok: false, reason: 'column_unsupported' })
  })

  it('カスタム項目の定義 id が分からなければ column_unsupported（承認する対応を作れない）', () => {
    const { id: _id, ...noId } = def
    void _id
    const out = buildResolvedMap(['Account'], { Account: planFields('Account', ['Name', 'Region__c'], [noId as never]) })
    expect(out).toEqual({ ok: false, reason: 'column_unsupported' })
  })

  it('対象のオブジェクトだけ入れる', () => {
    const out = buildResolvedMap(['Contact'], { Account: accountPlans(), Contact: contactPlans() })
    expect(out.ok && Object.keys(out.map)).toEqual(['Contact'])
  })
})

describe('resolveMapAndFingerprint（予行と同期で同じ関数）', () => {
  const run = (over: Record<string, unknown> = {}) => {
    const plans = canonicalizePlans(accountPlans(), ['Name', 'Industry', 'OwnerId', 'ParentId', 'Region__c'])
    return resolveMapAndFingerprint({
      sfOrgId: SF_ORG,
      direction: 'import',
      conflictWinner: 'salesforce',
      objects: ['Account'],
      plansByObject: { Account: plans },
      ...over,
    } as never)
  }

  it('指紋は resolved_map を材料に入れて作る', () => {
    const out = run()
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.fingerprint).toBe(
      computeFingerprint({
        sfOrgId: SF_ORG,
        direction: 'import',
        objects: ['Account'],
        fieldMap: { Account: ['Industry', 'Name', 'OwnerId', 'ParentId', 'Region__c'] },
        resolvedMap: out.map,
        conflictWinner: 'salesforce',
      }),
    )
  })

  it('カスタム項目の定義が作り直されると（定義 id が変わると）指紋が変わる', () => {
    const a = run()
    const plans = canonicalizePlans(planFields('Account', ['Name', 'Industry', 'OwnerId', 'ParentId', 'Region__c'], [{ ...def, id: '88888888-8888-4888-8888-888888888888' } as never]), [])
    const b = run({ plansByObject: { Account: plans } })
    expect(a.ok && b.ok && a.fingerprint !== b.fingerprint).toBe(true)
  })

  it('column_unsupported は指紋を作らず理由を返す', () => {
    const out = run({ plansByObject: { Account: [...planFields('Account', ['Name'], []), archivedPlan] } })
    expect(out).toEqual({ ok: false, reason: 'column_unsupported' })
  })
})
