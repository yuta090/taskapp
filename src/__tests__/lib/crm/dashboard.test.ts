import { describe, expect, it } from 'vitest'
import {
  periodRange,
  summarizeDashboard,
  type DashboardLead,
  type DashboardOpportunity,
  type DashboardStage,
  type DashboardTodo,
} from '@/lib/crm/dashboard'

// 日本の 2026-12-04 の昼
const NOW = new Date('2026-12-04T03:00:00Z')

const STAGES: DashboardStage[] = [
  { api_name: 'Prospecting', label: '対応待ち', sort_order: 10, is_closed: false, is_post_win: false },
  { api_name: 'Proposal', label: '見積提出', sort_order: 40, is_closed: false, is_post_win: false },
  { api_name: 'Scheduling', label: 'スケジュール調整', sort_order: 70, is_closed: false, is_post_win: true },
  { api_name: 'Closed Lost', label: '失注', sort_order: 90, is_closed: true, is_post_win: false },
  { api_name: 'Closed Won', label: '受注', sort_order: 100, is_closed: true, is_post_win: false },
]

function opp(over: Partial<DashboardOpportunity> = {}): DashboardOpportunity {
  return {
    id: 'o1',
    name: '基幹刷新',
    stage_name: 'Proposal',
    is_closed: false,
    is_won: false,
    amount: 1_000_000,
    probability: 50,
    close_date: '2026-12-20',
    owner_id: 'u1',
    ...over,
  }
}

function todo(over: Partial<DashboardTodo> = {}): DashboardTodo {
  return {
    sobject: 'Task',
    what_opportunity_id: 'o1',
    is_closed: false,
    activity_date: '2026-12-10',
    subject: '見積を送る',
    owner_id: 'u1',
    ...over,
  }
}

function lead(over: Partial<DashboardLead> = {}): DashboardLead {
  return {
    id: 'l1',
    name: '鈴木 一郎',
    company: '株式会社C',
    status: 'Open',
    is_converted: false,
    created_at: '2026-12-03T00:00:00Z',
    owner_id: 'u1',
    ...over,
  }
}

function summarize(input: Partial<Parameters<typeof summarizeDashboard>[0]> = {}) {
  return summarizeDashboard({
    opportunities: [],
    openTodos: [],
    leads: [],
    stages: STAGES,
    defaultLeadStatus: 'Open',
    period: 'month',
    ownerId: null,
    now: NOW,
    ...input,
  })
}

describe('periodRange（期間の始まりと終わり・日本の日付）', () => {
  it('今月は 1 日から月末まで', () => {
    expect(periodRange('month', NOW)).toEqual({ start: '2026-12-01', end: '2026-12-31' })
  })
  it('今四半期は 10〜12 月', () => {
    expect(periodRange('quarter', NOW)).toEqual({ start: '2026-10-01', end: '2026-12-31' })
  })
  it('今年は 1/1〜12/31', () => {
    expect(periodRange('year', NOW)).toEqual({ start: '2026-01-01', end: '2026-12-31' })
  })
  it('UTC では前の月末でも、日本で月が変わっていれば新しい月', () => {
    expect(periodRange('month', new Date('2026-10-31T15:30:00Z'))).toEqual({ start: '2026-11-01', end: '2026-11-30' })
  })
  it('2 月の末日はうるう年を考える', () => {
    expect(periodRange('month', new Date('2028-02-10T03:00:00Z')).end).toBe('2028-02-29')
  })
})

describe('summarizeDashboard の数字', () => {
  it('受注済みは期間内に完了予定日がある受注の金額の合計', () => {
    const s = summarize({
      opportunities: [
        opp({ id: 'a', stage_name: 'Closed Won', is_closed: true, is_won: true, amount: 3_000_000, close_date: '2026-12-02' }),
        opp({ id: 'b', stage_name: 'Closed Won', is_closed: true, is_won: true, amount: 500_000, close_date: '2026-11-30' }),
        opp({ id: 'c', stage_name: 'Closed Lost', is_closed: true, is_won: false, amount: 9_000_000, close_date: '2026-12-02' }),
      ],
    })
    expect(s.wonAmount).toBe(3_000_000)
    expect(s.wonCount).toBe(1)
  })

  it('見込みは期間内に完了予定日が来る未完了の商談の 金額×確度', () => {
    const s = summarize({
      opportunities: [
        opp({ id: 'a', amount: 1_000_000, probability: 50 }),
        opp({ id: 'b', amount: 2_000_000, probability: 100, stage_name: 'Scheduling' }),
        opp({ id: 'c', amount: 4_000_000, probability: 50, close_date: '2027-01-10' }),
        opp({ id: 'd', amount: null, probability: 50 }),
        opp({ id: 'e', amount: 1_000_000, probability: null }),
      ],
    })
    expect(s.forecastAmount).toBe(2_500_000)
  })

  it('完了予定日を過ぎた未完了の商談は見込みに入れない（要対応に出る）', () => {
    const s = summarize({ opportunities: [opp({ close_date: '2026-12-01' })], openTodos: [todo()] })
    expect(s.forecastAmount).toBe(0)
    expect(s.attentionCount).toBe(1)
  })
})

describe('summarizeDashboard のフェーズ別', () => {
  it('未完了のフェーズを並び順で、件数と金額を出す（0 件のフェーズも出す）', () => {
    const s = summarize({
      opportunities: [
        opp({ id: 'a', amount: 100 }),
        opp({ id: 'b', amount: 200 }),
        opp({ id: 'c', stage_name: 'Scheduling', amount: 50 }),
        opp({ id: 'd', stage_name: 'Closed Won', is_closed: true, is_won: true }),
      ],
    })
    expect(s.stages).toEqual([
      { api_name: 'Prospecting', label: '対応待ち', isPostWin: false, count: 0, amount: 0 },
      { api_name: 'Proposal', label: '見積提出', isPostWin: false, count: 2, amount: 300 },
      { api_name: 'Scheduling', label: 'スケジュール調整', isPostWin: true, count: 1, amount: 50 },
    ])
  })

  it('フェーズ別は期間で絞らない（いま動いている商談を全部見る）', () => {
    const s = summarize({ opportunities: [opp({ close_date: '2027-06-01' })] })
    expect(s.stages.find((r) => r.api_name === 'Proposal')?.count).toBe(1)
  })
})

describe('summarizeDashboard の要対応', () => {
  it('商談の抜け漏れとリードの未着手 3 日を、まとめて並べる', () => {
    const s = summarize({
      opportunities: [opp({ id: 'a', name: '期限切れ' }), opp({ id: 'b', name: '問題なし' })],
      openTodos: [todo({ what_opportunity_id: 'a', activity_date: '2026-12-01' }), todo({ what_opportunity_id: 'b' })],
      leads: [lead({ id: 'l1', created_at: '2026-11-30T00:00:00Z' }), lead({ id: 'l2', created_at: '2026-12-03T00:00:00Z' })],
    })
    expect(s.attention).toEqual([
      { kind: 'opportunity', id: 'a', name: '期限切れ', ownerId: 'u1', reasons: ['期限切れのToDoあり'] },
      { kind: 'lead', id: 'l1', name: '鈴木 一郎（株式会社C）', ownerId: 'u1', reasons: ['未着手3日'] },
    ])
    expect(s.attentionCount).toBe(2)
  })

  it('ToDo の読み込みが終わっていない（openTodos が null）ときは商談の抜け漏れを出さない', () => {
    const s = summarize({ opportunities: [opp()], openTodos: null })
    expect(s.attention).toEqual([])
    expect(s.followUpReady).toBe(false)
  })
})

describe('summarizeDashboard の担当者で絞る', () => {
  it('担当者を選ぶと、数字・フェーズ別・要対応がその人の分だけになる', () => {
    const s = summarize({
      ownerId: 'u2',
      opportunities: [opp({ id: 'a', owner_id: 'u1' }), opp({ id: 'b', owner_id: 'u2', amount: 200, probability: 100 })],
      openTodos: [todo({ what_opportunity_id: 'b', owner_id: 'u2' })],
      leads: [lead({ owner_id: 'u1', created_at: '2026-11-01T00:00:00Z' })],
    })
    expect(s.forecastAmount).toBe(200)
    expect(s.stages.find((r) => r.api_name === 'Proposal')?.count).toBe(1)
    expect(s.attention).toEqual([])
  })

  it('担当者で絞っても、商談の次の ToDo がほかの人の担当なら「ToDo 未設定」にしない', () => {
    const s = summarize({
      ownerId: 'u1',
      opportunities: [opp({ id: 'a', owner_id: 'u1' })],
      openTodos: [todo({ what_opportunity_id: 'a', owner_id: 'u2' })],
    })
    expect(s.attention).toEqual([])
  })

  it('担当者で絞ったとき、期限切れの ToDo はその人の分だけ数える', () => {
    const s = summarize({
      ownerId: 'u1',
      opportunities: [opp({ id: 'a', owner_id: 'u1' })],
      openTodos: [
        todo({ what_opportunity_id: 'a', owner_id: 'u2', activity_date: '2026-12-01' }),
        todo({ what_opportunity_id: 'a', owner_id: 'u1', activity_date: '2026-12-01' }),
      ],
    })
    expect(s.owners).toEqual([{ ownerId: 'u1', openCount: 1, forecastAmount: expect.any(Number), overdueTodos: 1 }])
  })
})

describe('summarizeDashboard の担当者別', () => {
  it('担当者ごとに未完了の商談数・見込み・期限切れの ToDo 数を出し、見込みの大きい順に並べる', () => {
    const s = summarize({
      opportunities: [
        opp({ id: 'a', owner_id: 'u1', amount: 100, probability: 100 }),
        opp({ id: 'b', owner_id: 'u2', amount: 900, probability: 100 }),
        opp({ id: 'c', owner_id: 'u2', amount: 100, probability: 100, close_date: '2027-03-01' }),
        opp({ id: 'd', owner_id: null, amount: 50, probability: 100 }),
      ],
      openTodos: [
        todo({ owner_id: 'u1', activity_date: '2026-12-01' }),
        todo({ owner_id: 'u1', activity_date: '2026-12-02' }),
        todo({ owner_id: 'u2', activity_date: '2026-12-04' }),
      ],
    })
    expect(s.owners).toEqual([
      { ownerId: 'u2', openCount: 2, forecastAmount: 900, overdueTodos: 0 },
      { ownerId: 'u1', openCount: 1, forecastAmount: 100, overdueTodos: 2 },
      { ownerId: null, openCount: 1, forecastAmount: 50, overdueTodos: 0 },
    ])
  })
})
