import { describe, it, expect } from 'vitest'
import {
  groupCompanies,
  filterCompanies,
  pickOpenOpportunities,
  pickNextTodo,
  NO_NAME_LABEL,
} from '@/lib/crm/crossAccounts'

function acc(id: string, name: string, corporate_number: string | null = null, archived_at: string | null = null) {
  return { id, name, corporate_number, archived_at }
}

describe('groupCompanies', () => {
  it('法人番号が同じ取引先は、名前が違っても 1 社にまとまる（法人番号で寄せた印）', () => {
    const out = groupCompanies([
      { spaceId: 's1', spaceName: '営業A', accounts: [acc('a1', '株式会社ソレカラ', '1234567890123')] },
      { spaceId: 's2', spaceName: '営業B', accounts: [acc('b1', 'SOREKARA', '１２３４５６７８９０１２３')] },
    ])
    expect(out).toHaveLength(1)
    expect(out[0].by).toBe('corporate')
    expect(out[0].sameNameWarning).toBe(false)
    expect(out[0].entries.map((e) => [e.spaceId, e.accountId])).toEqual([
      ['s1', 'a1'],
      ['s2', 'b1'],
    ])
  })

  it('法人番号が無くても、正規化した名前が同じなら寄せて「名前が同じ」の印を持つ', () => {
    const out = groupCompanies([
      { spaceId: 's1', spaceName: '営業A', accounts: [acc('a1', '株式会社ソレカラ')] },
      { spaceId: 's2', spaceName: '営業B', accounts: [acc('b1', 'ソレカラ（株）')] },
    ])
    expect(out).toHaveLength(1)
    expect(out[0].by).toBe('name')
    expect(out[0].sameNameWarning).toBe(true)
  })

  it('取引先が 1 つだけの会社には「名前が同じ」の印を付けない', () => {
    const out = groupCompanies([{ spaceId: 's1', spaceName: '営業A', accounts: [acc('a1', '株式会社ソレカラ')] }])
    expect(out[0].sameNameWarning).toBe(false)
  })

  it('同じ space の中で名前が同じ取引先が 2 つあっても、印が付く（2 つ以上の取引先）', () => {
    const out = groupCompanies([{ spaceId: 's1', spaceName: '営業A', accounts: [acc('a1', 'ソレカラ'), acc('a2', 'ソレカラ株式会社')] }])
    expect(out).toHaveLength(1)
    expect(out[0].entries).toHaveLength(2)
    expect(out[0].sameNameWarning).toBe(true)
  })

  it('法人番号がある取引先と無い取引先は、名前が同じでも別の会社として扱う', () => {
    const out = groupCompanies([
      { spaceId: 's1', spaceName: '営業A', accounts: [acc('a1', 'ソレカラ', '1234567890123')] },
      { spaceId: 's2', spaceName: '営業B', accounts: [acc('b1', 'ソレカラ')] },
    ])
    expect(out).toHaveLength(2)
  })

  it('表示名は代表の取引先名（アーカイブしていないものを優先して先頭）', () => {
    const out = groupCompanies([
      { spaceId: 's1', spaceName: '営業A', accounts: [acc('a1', '旧 ソレカラ', null, '2026-01-01T00:00:00Z')] },
      { spaceId: 's2', spaceName: '営業B', accounts: [acc('b1', '株式会社ソレカラ')] },
    ])
    expect(out[0].name).toBe('株式会社ソレカラ')
  })

  it('名前も法人番号も空の取引先は、1 社 1 行にする（id を鍵にする）', () => {
    const out = groupCompanies([
      { spaceId: 's1', spaceName: '営業A', accounts: [acc('a1', ''), acc('a2', '  ')] },
      { spaceId: 's2', spaceName: '営業B', accounts: [acc('b1', '')] },
    ])
    expect(out).toHaveLength(3)
    expect(new Set(out.map((c) => c.key)).size).toBe(3)
    expect(out.every((c) => c.name === NO_NAME_LABEL)).toBe(true)
    expect(out.every((c) => !c.sameNameWarning)).toBe(true)
  })

  it('会社は表示名の順（ja）に並ぶ。プロジェクトは space 名の順に並ぶ', () => {
    const out = groupCompanies([
      { spaceId: 's2', spaceName: 'ブ', accounts: [acc('b1', 'ヤマダ'), acc('b2', 'アイウ')] },
      { spaceId: 's1', spaceName: 'ア', accounts: [acc('a1', 'ヤマダ')] },
    ])
    expect(out.map((c) => c.name)).toEqual(['アイウ', 'ヤマダ'])
    expect(out[1].entries.map((e) => e.spaceName)).toEqual(['ア', 'ブ'])
  })

  it('取引先の無い space・空の入力は空の一覧', () => {
    expect(groupCompanies([])).toEqual([])
    expect(groupCompanies([{ spaceId: 's1', spaceName: 'A', accounts: [] }])).toEqual([])
  })
})

describe('filterCompanies', () => {
  const companies = groupCompanies([
    { spaceId: 's1', spaceName: 'A', accounts: [acc('a1', '株式会社ソレカラ'), acc('a2', 'ヤマダ商事')] },
  ])
  it('空の検索語は全件', () => {
    expect(filterCompanies(companies, '  ')).toBe(companies)
  })
  it('全角半角・法人格・大文字小文字をそろえて、会社名に含まれるものだけ残す', () => {
    expect(filterCompanies(companies, 'ソレ').map((c) => c.name)).toEqual(['株式会社ソレカラ'])
    expect(filterCompanies(companies, '（株）ソレカラ').map((c) => c.name)).toEqual(['株式会社ソレカラ'])
    expect(filterCompanies(companies, 'やまだ')).toEqual([])
  })
})

describe('pickOpenOpportunities / pickNextTodo', () => {
  it('未完了で、その取引先の商談だけ', () => {
    const rows = [
      { id: 'o1', account_id: 'a1', is_closed: false },
      { id: 'o2', account_id: 'a1', is_closed: true },
      { id: 'o3', account_id: 'a2', is_closed: false },
    ]
    expect(pickOpenOpportunities(rows, 'a1').map((o) => o.id)).toEqual(['o1'])
  })

  it('次の ToDo は、その取引先の未完了のうち期日が最も早い 1 件（期日なしは最後）', () => {
    const rows = [
      { id: 't1', account_id: 'a1', activity_date: null, is_closed: false, sobject: 'Task' as const },
      { id: 't2', account_id: 'a1', activity_date: '2026-12-20', is_closed: false, sobject: 'Task' as const },
      { id: 't3', account_id: 'a1', activity_date: '2026-12-10', is_closed: false, sobject: 'Task' as const },
      { id: 't4', account_id: 'a2', activity_date: '2026-12-01', is_closed: false, sobject: 'Task' as const },
      { id: 't5', account_id: 'a1', activity_date: '2026-12-02', is_closed: true, sobject: 'Task' as const },
    ]
    expect(pickNextTodo(rows, 'a1')?.id).toBe('t3')
    expect(pickNextTodo(rows, 'zzz')).toBeNull()
  })
})
