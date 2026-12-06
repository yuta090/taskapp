import { describe, expect, it } from 'vitest'
import { CONTACT_ROLES, contactRoleLabel, sortContactRoles } from '@/lib/crm/contactRoles'

// 商談の責任者の役割。DB には SF の API 値（英語）を保存し、画面には日本語の表示名を出す

describe('CONTACT_ROLES', () => {
  it('SF の API 値 8 つと日本語の表示名が、設計書の順で並ぶ', () => {
    expect(CONTACT_ROLES.map((r) => [r.value, r.label])).toEqual([
      ['Decision Maker', '決裁者'],
      ['Economic Buyer', '予算決定者'],
      ['Evaluator', '評価者'],
      ['Executive Sponsor', '経営層の後援者'],
      ['Influencer', '影響者'],
      ['Technical Buyer', '技術面の決定者'],
      ['Business User', '利用部門'],
      ['Other', 'その他'],
    ])
  })
})

describe('contactRoleLabel', () => {
  it('API 値から日本語の表示名を引く', () => {
    expect(contactRoleLabel('Decision Maker')).toBe('決裁者')
    expect(contactRoleLabel('Other')).toBe('その他')
  })
  it('定数にない値（SF の取り込みで来た値）はそのまま出す', () => {
    expect(contactRoleLabel('Champion')).toBe('Champion')
  })
  it('空・未設定は空文字', () => {
    expect(contactRoleLabel(null)).toBe('')
    expect(contactRoleLabel(undefined)).toBe('')
    expect(contactRoleLabel('')).toBe('')
  })
})

describe('sortContactRoles', () => {
  const row = (id: string, is_primary: boolean) => ({ id, is_primary })
  it('主を先頭に、あとは元の順', () => {
    const rows = [row('a', false), row('b', true), row('c', false)]
    expect(sortContactRoles(rows).map((r) => r.id)).toEqual(['b', 'a', 'c'])
  })
  it('元の配列は変えない', () => {
    const rows = [row('a', false), row('b', true)]
    sortContactRoles(rows)
    expect(rows.map((r) => r.id)).toEqual(['a', 'b'])
  })
})
