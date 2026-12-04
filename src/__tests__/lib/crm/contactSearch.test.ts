import { describe, expect, it } from 'vitest'
import { filterContacts, kanaOf, type ContactSearchRow } from '@/lib/crm/contactSearch'

// 責任者の絞り込み（手元の全件に対する純粋関数）。氏名・フリガナ・取引先名・電話・メールで探す

function row(over: Partial<ContactSearchRow> & { id: string; name: string }): ContactSearchRow {
  return {
    last_name_kana: null,
    first_name_kana: null,
    account_id: null,
    email: null,
    phone: null,
    mobile_phone: null,
    phone_digits: null,
    owner_id: null,
    ...over,
  }
}

const ME = 'user-me'
const OTHER = 'user-other'

const ROWS: ContactSearchRow[] = [
  row({ id: 'a', name: '田中 太郎', last_name_kana: 'タナカ', first_name_kana: 'タロウ', account_id: 'acc-1', email: 'Taro.Tanaka@example.com', phone: '03-1234-5678', phone_digits: '0312345678 ', owner_id: ME }),
  row({ id: 'b', name: '佐藤 花子', last_name_kana: 'さとう', first_name_kana: 'はなこ', account_id: 'acc-2', mobile_phone: '090-1111-2222', phone_digits: ' 09011112222', owner_id: OTHER }),
  row({ id: 'c', name: '鈴木', account_id: null, owner_id: null }),
]
const ACCOUNT_NAMES = new Map([
  ['acc-1', '株式会社アルカラ'],
  ['acc-2', '山田工業'],
])
const base = { ownerFilter: 'all' as const, meId: ME, query: '', accountNameOf: (id: string | null) => (id ? ACCOUNT_NAMES.get(id) ?? null : null) }

describe('kanaOf', () => {
  it('姓と名のフリガナをつなぐ。片方だけでも出す', () => {
    expect(kanaOf({ last_name_kana: 'タナカ', first_name_kana: 'タロウ' })).toBe('タナカ タロウ')
    expect(kanaOf({ last_name_kana: 'タナカ', first_name_kana: null })).toBe('タナカ')
    expect(kanaOf({ last_name_kana: null, first_name_kana: null })).toBe('')
  })
})

describe('filterContacts', () => {
  it('検索語が空なら全件（元の並びのまま）', () => {
    expect(filterContacts(ROWS, base).map((r) => r.id)).toEqual(['a', 'b', 'c'])
  })

  it('担当: 自分・全員・特定の人', () => {
    expect(filterContacts(ROWS, { ...base, ownerFilter: 'me' }).map((r) => r.id)).toEqual(['a'])
    expect(filterContacts(ROWS, { ...base, ownerFilter: OTHER }).map((r) => r.id)).toEqual(['b'])
  })

  it('自分が分からないときの「自分」は 0 件', () => {
    expect(filterContacts(ROWS, { ...base, ownerFilter: 'me', meId: null })).toEqual([])
  })

  it('氏名で探せる（姓と名の間の空白は無視する）', () => {
    expect(filterContacts(ROWS, { ...base, query: '田中' }).map((r) => r.id)).toEqual(['a'])
    expect(filterContacts(ROWS, { ...base, query: '田中太郎' }).map((r) => r.id)).toEqual(['a'])
    expect(filterContacts(ROWS, { ...base, query: '田中 太郎' }).map((r) => r.id)).toEqual(['a'])
  })

  it('フリガナで探せる（ひらがな・カタカナの違いを越える）', () => {
    expect(filterContacts(ROWS, { ...base, query: 'さとう' }).map((r) => r.id)).toEqual(['b'])
    expect(filterContacts(ROWS, { ...base, query: 'サトウ' }).map((r) => r.id)).toEqual(['b'])
    expect(filterContacts(ROWS, { ...base, query: 'たなかたろう' }).map((r) => r.id)).toEqual(['a'])
  })

  it('取引先名で探せる', () => {
    expect(filterContacts(ROWS, { ...base, query: 'アルカラ' }).map((r) => r.id)).toEqual(['a'])
    expect(filterContacts(ROWS, { ...base, query: '山田工業' }).map((r) => r.id)).toEqual(['b'])
  })

  it('取引先名が変わったら、その名前で探せる（キャッシュで古い名前を引きずらない）', () => {
    expect(filterContacts(ROWS, { ...base, query: '旧社名' })).toEqual([])
    const renamed = { ...base, query: '新社名', accountNameOf: (id: string | null) => (id === 'acc-1' ? '新社名株式会社' : null) }
    expect(filterContacts(ROWS, renamed).map((r) => r.id)).toEqual(['a'])
  })

  it('メールで探せる（大文字小文字は区別しない）', () => {
    expect(filterContacts(ROWS, { ...base, query: 'taro.tanaka@example' }).map((r) => r.id)).toEqual(['a'])
  })

  it('電話・携帯を数字だけで探せる（ハイフンの有無を越える）', () => {
    expect(filterContacts(ROWS, { ...base, query: '0312345678' }).map((r) => r.id)).toEqual(['a'])
    expect(filterContacts(ROWS, { ...base, query: '03-1234' }).map((r) => r.id)).toEqual(['a'])
    expect(filterContacts(ROWS, { ...base, query: '090-1111' }).map((r) => r.id)).toEqual(['b'])
  })

  it('数字 1 桁では電話に当てない（ほぼ全件に当たるため）', () => {
    expect(filterContacts(ROWS, { ...base, query: '0' })).toEqual([])
  })

  it('担当と検索語は両方に当てはまるものだけ', () => {
    expect(filterContacts(ROWS, { ...base, ownerFilter: OTHER, query: '田中' })).toEqual([])
  })
})
