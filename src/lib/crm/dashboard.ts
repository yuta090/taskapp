/**
 * 営業のダッシュボードの集計（CRM_SPEC 3-9）。手元に読み込んだ商談・未完了の ToDo・リードに対する純粋関数。
 *
 * 商談・ToDo・リードのタブと同じ hook の全件を使うので、通信を増やさずタブとキャッシュを共有する。
 * 抜け漏れの判定は followUp.ts をそのまま使う（商談タブのバッジと食い違わない）。
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 */
import { formatDateToLocalString } from '@/lib/gantt/dateUtils'
import { jstNow } from '@/lib/datetime/jstNow'
import {
  FOLLOW_UP_ISSUE_LABEL,
  LEAD_UNTOUCHED_LABEL,
  followUpIssuesByOpportunity,
  isLeadUntouched,
  todayJstYmd,
  type FollowUpTask,
} from '@/lib/crm/followUp'

export type DashboardPeriod = 'month' | 'quarter' | 'year'

export const DASHBOARD_PERIODS: ReadonlyArray<{ id: DashboardPeriod; label: string }> = [
  { id: 'month', label: '今月' },
  { id: 'quarter', label: '今四半期' },
  { id: 'year', label: '今年' },
]

export interface DashboardOpportunity {
  id: string
  name: string
  stage_name: string
  is_closed: boolean
  is_won: boolean
  amount: number | null
  probability: number | null
  /** 完了予定日（YYYY-MM-DD） */
  close_date: string
  owner_id: string | null
}

export interface DashboardTodo extends FollowUpTask {
  owner_id: string | null
}

export interface DashboardLead {
  id: string
  name: string
  company: string
  status: string
  is_converted: boolean
  created_at: string
  owner_id: string | null
}

export interface DashboardStage {
  api_name: string
  label: string
  sort_order: number
  is_closed: boolean
  is_post_win: boolean
}

export interface DashboardStageRow {
  api_name: string
  label: string
  isPostWin: boolean
  count: number
  amount: number
}

export interface DashboardAttention {
  kind: 'opportunity' | 'lead'
  id: string
  name: string
  ownerId: string | null
  reasons: string[]
}

export interface DashboardOwnerRow {
  ownerId: string | null
  /** 未完了の商談の数（期間で絞らない） */
  openCount: number
  /** 期間内の見込み（金額 × 確度） */
  forecastAmount: number
  /** 期限切れの ToDo の数 */
  overdueTodos: number
}

export interface DashboardSummary {
  period: { start: string; end: string }
  wonAmount: number
  wonCount: number
  forecastAmount: number
  attentionCount: number
  /** 未完了の ToDo を読み終えていて、商談の抜け漏れを判定できたか */
  followUpReady: boolean
  stages: DashboardStageRow[]
  attention: DashboardAttention[]
  owners: DashboardOwnerRow[]
}

function ymd(y: number, m: number, d: number): string {
  return formatDateToLocalString(new Date(y, m, d))
}

/** 期間の始まりと終わり（日本の日付・両端を含む） */
export function periodRange(period: DashboardPeriod, now: Date = new Date()): { start: string; end: string } {
  const d = jstNow(now)
  const y = d.getFullYear()
  const m = d.getMonth()
  if (period === 'year') return { start: ymd(y, 0, 1), end: ymd(y, 11, 31) }
  const startMonth = period === 'quarter' ? m - (m % 3) : m
  const months = period === 'quarter' ? 3 : 1
  return { start: ymd(y, startMonth, 1), end: ymd(y, startMonth + months, 0) }
}

/** 金額 × 確度（%）。どちらかが空なら 0 */
function weighted(o: DashboardOpportunity): number {
  if (o.amount == null || o.probability == null) return 0
  return (o.amount * o.probability) / 100
}

export interface SummarizeDashboardInput {
  opportunities: readonly DashboardOpportunity[]
  /** 未完了の ToDo。読み終えていない・上限で打ち切られたときは null（抜け漏れを判定しない） */
  openTodos: readonly DashboardTodo[] | null
  leads: readonly DashboardLead[]
  stages: readonly DashboardStage[]
  /** リードの既定の状況の api_name。読めていなければ null（未着手を判定しない） */
  defaultLeadStatus: string | null
  period: DashboardPeriod
  /** 担当者で絞る。null は全員 */
  ownerId: string | null
  now?: Date
}

export function summarizeDashboard(input: SummarizeDashboardInput): DashboardSummary {
  const now = input.now ?? new Date()
  const today = todayJstYmd(now)
  const period = periodRange(input.period, now)
  const mine = <T extends { owner_id: string | null }>(rows: readonly T[]): T[] =>
    input.ownerId == null ? [...rows] : rows.filter((r) => r.owner_id === input.ownerId)

  const opportunities = mine(input.opportunities)
  const openTodos = input.openTodos == null ? null : mine(input.openTodos)
  const leads = mine(input.leads)

  const inPeriod = (o: DashboardOpportunity) => o.close_date >= period.start && o.close_date <= period.end
  // 完了予定日を過ぎた未完了の商談は見込みに入れない（要対応に出る）
  const forecastable = (o: DashboardOpportunity) => !o.is_closed && inPeriod(o) && o.close_date >= today

  let wonAmount = 0
  let wonCount = 0
  let forecastAmount = 0
  for (const o of opportunities) {
    if (o.is_won && inPeriod(o)) {
      wonAmount += o.amount ?? 0
      wonCount += 1
    }
    if (forecastable(o)) forecastAmount += weighted(o)
  }

  // フェーズ別: 未完了のフェーズを並び順で（期間で絞らない）
  const stageRows: DashboardStageRow[] = [...input.stages]
    .filter((s) => !s.is_closed)
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((s) => ({ api_name: s.api_name, label: s.label, isPostWin: s.is_post_win, count: 0, amount: 0 }))
  const stageByName = new Map(stageRows.map((r) => [r.api_name, r]))
  for (const o of opportunities) {
    if (o.is_closed) continue
    const row = stageByName.get(o.stage_name)
    if (!row) continue
    row.count += 1
    row.amount += o.amount ?? 0
  }

  // 要対応: 商談の抜け漏れ → リードの未着手
  const attention: DashboardAttention[] = []
  if (openTodos != null) {
    // 商談の次の ToDo はほかの人の担当でもよいので、担当者で絞る前の ToDo で判定する
    const issues = followUpIssuesByOpportunity(opportunities, input.openTodos ?? [], input.stages, now)
    for (const o of opportunities) {
      const list = issues.get(o.id) ?? []
      if (list.length === 0) continue
      attention.push({
        kind: 'opportunity',
        id: o.id,
        name: o.name,
        ownerId: o.owner_id,
        reasons: list.map((i) => FOLLOW_UP_ISSUE_LABEL[i]),
      })
    }
  }
  for (const l of leads) {
    if (!isLeadUntouched(l, input.defaultLeadStatus, now)) continue
    attention.push({
      kind: 'lead',
      id: l.id,
      name: l.company ? `${l.name}（${l.company}）` : l.name,
      ownerId: l.owner_id,
      reasons: [LEAD_UNTOUCHED_LABEL],
    })
  }

  // 担当者別
  const owners = new Map<string | null, DashboardOwnerRow>()
  const ownerRow = (id: string | null) => {
    let row = owners.get(id)
    if (!row) {
      row = { ownerId: id, openCount: 0, forecastAmount: 0, overdueTodos: 0 }
      owners.set(id, row)
    }
    return row
  }
  for (const o of opportunities) {
    if (o.is_closed) continue
    const row = ownerRow(o.owner_id)
    row.openCount += 1
    if (forecastable(o)) row.forecastAmount += weighted(o)
  }
  for (const t of openTodos ?? []) {
    if (t.sobject !== 'Task' || t.is_closed || t.activity_date == null || t.activity_date >= today) continue
    ownerRow(t.owner_id).overdueTodos += 1
  }
  // 見込みの大きい順。未割り当ては最後
  const ownerRows = [...owners.values()].sort((a, b) => {
    if ((a.ownerId == null) !== (b.ownerId == null)) return a.ownerId == null ? 1 : -1
    return b.forecastAmount - a.forecastAmount || b.openCount - a.openCount
  })

  return {
    period,
    wonAmount,
    wonCount,
    forecastAmount,
    attentionCount: attention.length,
    followUpReady: openTodos != null,
    stages: stageRows,
    attention,
    owners: ownerRows,
  }
}
