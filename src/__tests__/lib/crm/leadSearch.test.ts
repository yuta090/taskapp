import { describe, expect, it } from 'vitest'
import { filterLeads, filterLeadsByQuery, type LeadSearchRow } from '@/lib/crm/leadSearch'

// リードの絞り込み（手元の全件に対する純粋関数）。担当・状況の見方・取引開始済みも

const row = (over: Partial<LeadSearchRow> & { id: string }): LeadSearchRow => ({
  status: '未対応',
  is_converted: false,
  owner_id: null,
  ...over,
})

const ME = 'user-me'
const OTHER = 'user-other'
const DEFAULT_STATUS = '未対応'

const ROWS: LeadSearchRow[] = [
  row({ id: 'a', status: '未対応', owner_id: ME }),
  row({ id: 'b', status: '対応中', owner_id: OTHER }),
  row({ id: 'c', status: '見送り', owner_id: null }),
  row({ id: 'd', status: '取引開始済み', is_converted: true, owner_id: ME }),
]

const ids = (rows: LeadSearchRow[]) => rows.map((r) => r.id)
const base = { ownerFilter: 'all', meId: ME, statusView: 'all', includeConverted: false, defaultStatus: DEFAULT_STATUS } as const

describe('filterLeads', () => {
  it('既定（全員・すべて・取引開始済みを含めない）は、未変換だけを元の並びで返す', () => {
    expect(ids(filterLeads(ROWS, base))).toEqual(['a', 'b', 'c'])
  })

  it('「取引開始済みも」を付けると、変換済みも出る', () => {
    expect(ids(filterLeads(ROWS, { ...base, includeConverted: true }))).toEqual(['a', 'b', 'c', 'd'])
  })

  it('担当: 自分は meId のもの。meId が無ければ 0 件', () => {
    expect(ids(filterLeads(ROWS, { ...base, ownerFilter: 'me' }))).toEqual(['a'])
    expect(ids(filterLeads(ROWS, { ...base, ownerFilter: 'me', meId: null }))).toEqual([])
  })

  it('担当: 担当者を選ぶと、その人のもの', () => {
    expect(ids(filterLeads(ROWS, { ...base, ownerFilter: OTHER }))).toEqual(['b'])
  })

  it('状況「未対応」は、既定の状況のものだけ', () => {
    expect(ids(filterLeads(ROWS, { ...base, statusView: 'new' }))).toEqual(['a'])
  })

  it('状況「対応中」は、既定でも取引開始済みでもないもの', () => {
    expect(ids(filterLeads(ROWS, { ...base, statusView: 'working', includeConverted: true }))).toEqual(['b', 'c'])
  })

  it('既定の状況が分からないとき、「未対応」は 0 件・「対応中」は未変換すべて', () => {
    expect(ids(filterLeads(ROWS, { ...base, statusView: 'new', defaultStatus: null }))).toEqual([])
    expect(ids(filterLeads(ROWS, { ...base, statusView: 'working', defaultStatus: null }))).toEqual(['a', 'b', 'c'])
  })
})

describe('filterLeadsByQuery', () => {
  const leads = [
    { id: 'a', name: '山田 太郎', last_name_kana: 'ヤマダ', first_name_kana: 'タロウ', company: '株式会社アルファ', company_kana: 'アルファ', email: 'taro@Example.com', phone: '03-1111-2222', mobile_phone: null, phone_digits: '0311112222 ' },
    { id: 'b', name: '佐藤 花子', last_name_kana: null, first_name_kana: null, company: 'ベータ商事', company_kana: null, email: null, phone: null, mobile_phone: '090-3333-4444', phone_digits: ' 09033334444' },
  ]
  const ids = (q: string) => filterLeadsByQuery(leads, q).map((r) => r.id)

  it('空の検索語は全部を元の並びで返す', () => {
    expect(ids('')).toEqual(['a', 'b'])
    expect(ids('   ')).toEqual(['a', 'b'])
  })

  it('氏名・フリガナ・会社名・メールに部分一致（全角半角・大文字小文字・かな種・空白を無視）', () => {
    expect(ids('山田')).toEqual(['a'])
    expect(ids('やまだ')).toEqual(['a'])
    expect(ids('アルファ')).toEqual(['a'])
    expect(ids('ＴＡＲＯ@example')).toEqual(['a'])
    expect(ids('山田太郎')).toEqual(['a'])
    expect(ids('ベータ')).toEqual(['b'])
  })

  it('電話は数字だけで（2 桁以上・電話の形のときだけ）', () => {
    expect(ids('03-1111')).toEqual(['a'])
    expect(ids('09033334444')).toEqual(['b'])
  })

  it('当たらなければ空', () => {
    expect(ids('ぜんぜん無い')).toEqual([])
  })
})
