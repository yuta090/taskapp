import { describe, expect, it } from 'vitest'
import {
  CRM_GLOBAL_SEARCH_DEBOUNCE_MS,
  CRM_GLOBAL_SEARCH_KINDS,
  groupSearchHits,
  isGlobalSearchQuery,
  searchHitHref,
  searchPageHref,
  type CrmSearchHit,
} from '@/lib/crm/globalSearch'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

const BASE = '/o1/project/s1'

function hit(kind: CrmSearchHit['kind'], id: string): CrmSearchHit {
  return { kind, id, title: id, subtitle: '', extra: '' }
}

describe('isGlobalSearchQuery（2 文字以上）', () => {
  it('空白を除いて 2 文字以上なら true', () => {
    expect(isGlobalSearchQuery('山田')).toBe(true)
    expect(isGlobalSearchQuery('  山田  ')).toBe(true)
  })
  it('1 文字・空・空白だけは false（全角の空白も）', () => {
    expect(isGlobalSearchQuery('山')).toBe(false)
    expect(isGlobalSearchQuery('')).toBe(false)
    expect(isGlobalSearchQuery('   ')).toBe(false)
    expect(isGlobalSearchQuery('　山　')).toBe(false)
  })
  it('サロゲートペアの文字は 1 文字と数える', () => {
    expect(isGlobalSearchQuery('𠮷')).toBe(false)
    expect(isGlobalSearchQuery('𠮷野')).toBe(true)
  })
})

describe('定数', () => {
  it('待ち時間は 250ms', () => {
    expect(CRM_GLOBAL_SEARCH_DEBOUNCE_MS).toBe(250)
  })
  it('種類の並びは 取引先 / 責任者 / リード / 商談', () => {
    expect(CRM_GLOBAL_SEARCH_KINDS.map((k) => k.label)).toEqual(['取引先', '責任者', 'リード', '商談'])
  })
})

describe('searchHitHref（行を押したときの行き先）', () => {
  it('取引先 → 取引先タブ ?account=', () => {
    expect(searchHitHref(BASE, hit('account', 'a1'))).toBe(`${BASE}/crm/accounts?account=a1`)
  })
  it('責任者 → 責任者タブ ?contact=', () => {
    expect(searchHitHref(BASE, hit('contact', 'c1'))).toBe(`${BASE}/crm/contacts?contact=c1`)
  })
  it('リード → リードタブ ?lead=', () => {
    expect(searchHitHref(BASE, hit('lead', 'l1'))).toBe(`${BASE}/crm/leads?lead=l1`)
  })
  it('商談 → 商談タブ ?opportunity=', () => {
    expect(searchHitHref(BASE, hit('opportunity', 'o1'))).toBe(`${BASE}/crm/opportunities?opportunity=o1`)
  })
})

describe('searchPageHref（Enter の行き先）', () => {
  it('検索語を前後の空白を除いて URL エンコードで付ける', () => {
    expect(searchPageHref(BASE, '  山田 商事 ')).toBe(`${BASE}/crm/search?q=${encodeURIComponent('山田 商事')}`)
  })
  it('& や # を含んでも壊れない', () => {
    expect(searchPageHref(BASE, 'a&b#c')).toBe(`${BASE}/crm/search?q=a%26b%23c`)
  })
})

describe('groupSearchHits（種類ごとにまとめる）', () => {
  it('4 種類すべてのキーを持ち、空の種類は空配列。返ってきた順を保つ', () => {
    const grouped = groupSearchHits([hit('lead', 'l1'), hit('account', 'a1'), hit('account', 'a2')])
    expect(grouped.account.map((h) => h.id)).toEqual(['a1', 'a2'])
    expect(grouped.contact).toEqual([])
    expect(grouped.lead.map((h) => h.id)).toEqual(['l1'])
    expect(grouped.opportunity).toEqual([])
  })
  it('知らない種類は捨てる', () => {
    const grouped = groupSearchHits([{ kind: 'weird', id: 'x', title: '', subtitle: '', extra: '' } as unknown as CrmSearchHit])
    expect(Object.values(grouped).flat()).toEqual([])
  })
})

describe('キー', () => {
  it('横断検索のキーは [crm, search, spaceId, q]', () => {
    expect(crmQueryKeys.globalSearch('s1', '山田')).toEqual(['crm', 'search', 's1', '山田'])
  })
})
