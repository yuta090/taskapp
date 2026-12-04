import { describe, expect, it } from 'vitest'
import {
  defaultCloseDate,
  defaultStageOf,
  formatAmountYen,
  parseAmountInput,
  probabilityFor,
  sortedStages,
} from '@/lib/crm/opportunityFields'
import type { CrmOpportunityStage } from '@/types/database'

function stage(over: Partial<CrmOpportunityStage> & { api_name: string; sort_order: number }): CrmOpportunityStage {
  return {
    id: `st-${over.api_name}`,
    space_id: 'space-1',
    org_id: 'org-1',
    created_by: null,
    updated_by: null,
    created_at: '2026-01-01T00:00:00+09:00',
    updated_at: '2026-01-01T00:00:00+09:00',
    label: over.api_name,
    is_active: true,
    is_closed: false,
    is_won: false,
    is_post_win: false,
    is_default: false,
    default_probability: 20,
    forecast_category: 'Pipeline',
    ...over,
  }
}

const STAGES = [
  stage({ api_name: '受注', sort_order: 100, is_closed: true, is_won: true, default_probability: 100 }),
  stage({ api_name: '見積提出', sort_order: 40, is_default: true, default_probability: 50 }),
  stage({ api_name: '対応待ち', sort_order: 10 }),
  stage({ api_name: '旧フェーズ', sort_order: 5, is_active: false }),
]

describe('defaultCloseDate', () => {
  it('日本の今日から 30 日後（DB の既定と同じ）', () => {
    // 2026-12-04 12:00 JST = 03:00 UTC
    expect(defaultCloseDate(new Date('2026-12-04T03:00:00Z'))).toBe('2027-01-03')
  })

  it('UTC ではまだ前日でも、日本の日付で数える（日本の 2026-12-05 朝 7 時 = UTC の 12-04 22 時）', () => {
    expect(defaultCloseDate(new Date('2026-12-04T22:00:00Z'))).toBe('2027-01-04')
  })
})

describe('sortedStages / defaultStageOf', () => {
  it('並び順（sort_order）で返す。元の配列は変えない', () => {
    const before = STAGES.map((s) => s.api_name)
    expect(sortedStages(STAGES).map((s) => s.api_name)).toEqual(['旧フェーズ', '対応待ち', '見積提出', '受注'])
    expect(STAGES.map((s) => s.api_name)).toEqual(before)
  })

  it('既定のフェーズは is_default の有効なもの。無ければ先頭の有効なフェーズ', () => {
    expect(defaultStageOf(STAGES)?.api_name).toBe('見積提出')
    expect(defaultStageOf(STAGES.map((s) => ({ ...s, is_default: false })))?.api_name).toBe('対応待ち')
    expect(defaultStageOf([])).toBeNull()
  })
})

describe('probabilityFor', () => {
  it('フェーズの既定の確度を返す。フェーズが無ければ null', () => {
    expect(probabilityFor(STAGES, '見積提出')).toBe(50)
    expect(probabilityFor(STAGES, 'ない')).toBeNull()
  })
})

describe('formatAmountYen / parseAmountInput', () => {
  it('金額は円のカンマ区切り。空は空', () => {
    expect(formatAmountYen(1234567)).toBe('¥1,234,567')
    expect(formatAmountYen(0)).toBe('¥0')
    expect(formatAmountYen(null)).toBe('')
  })

  it('入力: 空は null、全角・カンマ・円記号を許す', () => {
    expect(parseAmountInput('')).toBeNull()
    expect(parseAmountInput('  ')).toBeNull()
    expect(parseAmountInput('1,200,000')).toBe(1200000)
    expect(parseAmountInput('￥１２００')).toBe(1200)
    expect(parseAmountInput('500円')).toBe(500)
    expect(parseAmountInput('12.5')).toBe(12.5)
  })

  it('数に読めない・マイナス・桁あふれは undefined（保存しない）', () => {
    expect(parseAmountInput('abc')).toBeUndefined()
    expect(parseAmountInput('-5')).toBeUndefined()
    expect(parseAmountInput('1e3')).toBeUndefined()
    expect(parseAmountInput('99999999999999')).toBe(99999999999999) // numeric(16,2) は整数部 14 桁まで入る
    expect(parseAmountInput('999999999999999')).toBeUndefined() // 15 桁は入らない
    expect(parseAmountInput('1.234')).toBeUndefined() // 小数は 2 桁まで
  })
})
