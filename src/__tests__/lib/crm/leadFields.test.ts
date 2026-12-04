import { describe, expect, it } from 'vitest'
import {
  convertErrorMessage,
  convertedLeadStatusOf,
  defaultLeadStatusOf,
  defaultOpportunityNameFor,
  leadActivityErrorMessage,
  sortedLeadStatuses,
  switchableLeadStatuses,
} from '@/lib/crm/leadFields'

// リードの入力まわりの純粋関数。状況は名前でなく属性（既定・取引開始済み）で選ぶ

const st = (api: string, sort: number, over: { is_default?: boolean; is_converted?: boolean } = {}) => ({
  api_name: api,
  sort_order: sort,
  is_default: false,
  is_converted: false,
  ...over,
})

const STATUSES = [
  st('取引開始済み', 3, { is_converted: true }),
  st('未対応', 1, { is_default: true }),
  st('見送り', 4),
  st('対応中', 2),
]

describe('リード状況の選び方', () => {
  it('並び順（sort_order）で返し、元の配列は変えない', () => {
    expect(sortedLeadStatuses(STATUSES).map((s) => s.api_name)).toEqual(['未対応', '対応中', '取引開始済み', '見送り'])
    expect(STATUSES[0].api_name).toBe('取引開始済み')
  })

  it('既定は is_default のもの。無ければ取引開始済みでない先頭。何も無ければ null', () => {
    expect(defaultLeadStatusOf(STATUSES)?.api_name).toBe('未対応')
    expect(defaultLeadStatusOf([st('A', 1, { is_converted: true }), st('B', 2), st('C', 3)])?.api_name).toBe('B')
    expect(defaultLeadStatusOf([])).toBeNull()
  })

  it('取引開始済みの状況は is_converted のもの。無ければ null', () => {
    expect(convertedLeadStatusOf(STATUSES)?.api_name).toBe('取引開始済み')
    expect(convertedLeadStatusOf([st('未対応', 1)])).toBeNull()
  })

  it('手で選べる状況は、取引開始済みを除いた並び順（変換の関数だけが付けられる）', () => {
    expect(switchableLeadStatuses(STATUSES).map((s) => s.api_name)).toEqual(['未対応', '対応中', '見送り'])
  })
})

describe('defaultOpportunityNameFor', () => {
  it('会社名のあとにハイフンを付ける', () => {
    expect(defaultOpportunityNameFor('株式会社C')).toBe('株式会社C-')
  })
  it('会社名の前後の空白は取る', () => {
    expect(defaultOpportunityNameFor('  株式会社C ')).toBe('株式会社C-')
  })
})

describe('convertErrorMessage（取引の開始が失敗したときの文言）', () => {
  const err = (code: string, message = '') => Object.assign(new Error(message), { code })

  it('すでに取引開始済み（22023）', () => {
    expect(convertErrorMessage(err('22023', 'lead already converted'))).toContain('すでに取引を開始')
  })
  it('担当の人に営業のチェックが無い（22023）', () => {
    const message = convertErrorMessage(err('22023', 'owner has no crm access in this space'))
    expect(message).toContain('担当')
    // 相手先になった人（チェックの行は残っている）も同じ文言で断られる
    expect(message).toContain('社内')
  })
  it('取引開始済みの状況が無い（22023）', () => {
    expect(convertErrorMessage(err('22023', 'no converted lead status in this space'))).toContain('取引開始済み')
  })
  it('別の space の取引先（23503）', () => {
    expect(convertErrorMessage(err('23503', 'account not found in this space'))).toContain('取引先')
  })
  it('権限なし（42501）', () => {
    expect(convertErrorMessage(err('42501', 'forbidden'))).toContain('権限')
  })
  it('リードが見つからない（P0002）', () => {
    expect(convertErrorMessage(err('P0002', 'lead not found'))).toContain('見つかりません')
  })
  it('知らないエラーは固定の文言', () => {
    expect(convertErrorMessage(err('XX000', 'boom'))).toBe('取引を開始できませんでした')
    expect(convertErrorMessage(null)).toBe('取引を開始できませんでした')
  })
})

describe('leadActivityErrorMessage（取引開始済みのリードに活動を付けて断られたときの文言）', () => {
  const err = (code: string, message = '') => Object.assign(new Error(message), { code })

  it('取引開始済み（22023）は、責任者・取引先へ付けるよう案内する', () => {
    const message = leadActivityErrorMessage(err('22023', 'lead already converted'))
    expect(message).toContain('取引を開始済み')
    expect(message).toContain('責任者')
    expect(message).toContain('取引先')
  })
  it('それ以外のエラーは null（呼び出し側の既定の文言を使う）', () => {
    expect(leadActivityErrorMessage(err('42501', 'forbidden'))).toBeNull()
    expect(leadActivityErrorMessage(null)).toBeNull()
  })
})
