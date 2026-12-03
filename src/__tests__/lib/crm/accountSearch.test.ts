import { describe, expect, it } from 'vitest'
import {
  filterAccounts,
  findSimilarAccounts,
  normalizeSearchText,
  type AccountSearchRow,
} from '@/lib/crm/accountSearch'

// 取引先の絞り込みと、似た取引先の検出（手元の全件に対する純粋関数）

function row(over: Partial<AccountSearchRow> & { id: string; name: string }): AccountSearchRow {
  return {
    name_kana: null,
    account_number: null,
    phone: null,
    phone_digits: null,
    owner_id: null,
    archived_at: null,
    ...over,
  }
}

const ME = 'user-me'
const OTHER = 'user-other'

const ROWS: AccountSearchRow[] = [
  row({ id: 'a', name: '株式会社アルカラ', name_kana: 'カブシキガイシャアルカラ', account_number: 'A-001', phone: '03-1234-5678', phone_digits: '0312345678', owner_id: ME }),
  row({ id: 'b', name: '田中商事', name_kana: 'たなかしょうじ', account_number: 'A-002', phone: '06-9999-0000', phone_digits: '0699990000', owner_id: OTHER }),
  row({ id: 'c', name: '旧 山田工業', owner_id: ME, archived_at: '2026-01-01T00:00:00Z' }),
  row({ id: 'd', name: 'ＡＢＣ Trading', owner_id: null }),
]

describe('normalizeSearchText', () => {
  it('全角を半角に・大文字を小文字に・空白を除く', () => {
    expect(normalizeSearchText('ＡＢＣ Trading')).toBe('abctrading')
    expect(normalizeSearchText('  山田　太郎 ')).toBe('山田太郎')
  })

  it('カタカナをひらがなにそろえる', () => {
    expect(normalizeSearchText('タナカ')).toBe('たなか')
  })
})

describe('filterAccounts', () => {
  const base = { ownerFilter: 'all' as const, meId: ME, query: '', showArchived: false }

  it('既定ではアーカイブ済みを出さない。トグルで出す', () => {
    expect(filterAccounts(ROWS, base).map((r) => r.id)).toEqual(['a', 'b', 'd'])
    expect(filterAccounts(ROWS, { ...base, showArchived: true }).map((r) => r.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('担当: 自分・全員・特定の人', () => {
    expect(filterAccounts(ROWS, { ...base, ownerFilter: 'me' }).map((r) => r.id)).toEqual(['a'])
    expect(filterAccounts(ROWS, { ...base, ownerFilter: OTHER }).map((r) => r.id)).toEqual(['b'])
  })

  it('名前・かな・番号・電話で探せる（部分一致）', () => {
    expect(filterAccounts(ROWS, { ...base, query: 'アルカラ' }).map((r) => r.id)).toEqual(['a'])
    expect(filterAccounts(ROWS, { ...base, query: 'たなか' }).map((r) => r.id)).toEqual(['b'])
    expect(filterAccounts(ROWS, { ...base, query: 'タナカ' }).map((r) => r.id)).toEqual(['b'])
    expect(filterAccounts(ROWS, { ...base, query: 'a-002' }).map((r) => r.id)).toEqual(['b'])
    expect(filterAccounts(ROWS, { ...base, query: '9999' }).map((r) => r.id)).toEqual(['b'])
    expect(filterAccounts(ROWS, { ...base, query: '03-1234' }).map((r) => r.id)).toEqual(['a'])
  })

  it('全角・半角・大文字小文字の違いを越えて探せる', () => {
    expect(filterAccounts(ROWS, { ...base, query: 'abc' }).map((r) => r.id)).toEqual(['d'])
  })

  it('空白だけの検索語は絞り込まない', () => {
    expect(filterAccounts(ROWS, { ...base, query: '   ' })).toHaveLength(3)
  })

  it('どれにも当たらなければ空', () => {
    expect(filterAccounts(ROWS, { ...base, query: 'ぜんぜん' })).toEqual([])
  })

  it('絞り込みの条件を重ねられる', () => {
    expect(filterAccounts(ROWS, { ...base, ownerFilter: 'me', query: 'アルカラ' }).map((r) => r.id)).toEqual(['a'])
    expect(filterAccounts(ROWS, { ...base, ownerFilter: OTHER, query: 'アルカラ' })).toEqual([])
  })
})

describe('findSimilarAccounts', () => {
  it('会社の種類（株式会社など）の違いを越えて似た名前を見つける', () => {
    expect(findSimilarAccounts(ROWS, { name: 'アルカラ' }).map((r) => r.id)).toEqual(['a'])
    expect(findSimilarAccounts(ROWS, { name: '(株)アルカラ' }).map((r) => r.id)).toEqual(['a'])
  })

  it('かなが同じ取引先を見つける', () => {
    expect(findSimilarAccounts(ROWS, { name: '別名', kana: 'たなかしょうじ' }).map((r) => r.id)).toEqual(['b'])
  })

  it('電話番号（数字だけにして比べる）が同じ取引先を見つける', () => {
    expect(findSimilarAccounts(ROWS, { name: '別名', phone: '06 (9999) 0000' }).map((r) => r.id)).toEqual(['b'])
  })

  it('1文字だけでは似ているとしない', () => {
    expect(findSimilarAccounts(ROWS, { name: 'ア' })).toEqual([])
  })

  it('空の名前では何も返さない', () => {
    expect(findSimilarAccounts(ROWS, { name: '  ' })).toEqual([])
  })

  it('アーカイブ済みは出さず、件数は上限で切る', () => {
    expect(findSimilarAccounts(ROWS, { name: '山田工業' })).toEqual([])
    const many = Array.from({ length: 10 }, (_, i) => row({ id: `x${i}`, name: `サンプル商事${i}` }))
    expect(findSimilarAccounts(many, { name: 'サンプル商事' }, 3)).toHaveLength(3)
  })
})
