import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { CrmDashboardClient } from '@/app/(internal)/[orgId]/project/[spaceId]/crm/dashboard/CrmDashboardClient'

/**
 * 営業のダッシュボード（CRM_SPEC 3-9・PR26）。集計の中身は lib/crm/dashboard.test.ts で見る。
 * ここでは、タブと同じ hook から読んで 4 枚のカードに出すこと・絞り込み・Inspector を開くことを見る。
 */

const mockOpps = vi.fn()
const mockActivities = vi.fn()
const mockLeads = vi.fn()
const mockInspector = vi.fn()
const replaceQuery = vi.fn()

let searchParamsValue = new URLSearchParams()
vi.mock('next/navigation', () => ({ useSearchParams: () => searchParamsValue }))
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))
vi.mock('@/components/crm/replaceQuery', () => ({ replaceQuery: (...a: unknown[]) => replaceQuery(...a) }))
vi.mock('@/components/crm/useCrmInspector', () => ({ useCrmInspector: (...a: unknown[]) => mockInspector(...a) }))
vi.mock('@/lib/hooks/useCrmPermissions', () => ({ useCrmPermissions: () => ({ meId: 'u1' }) }))
vi.mock('@/lib/hooks/useCrmOpportunities', () => ({ useCrmOpportunities: (...a: unknown[]) => mockOpps(...a) , CRM_OPPORTUNITIES_MAX_ROWS: 10000 }))
vi.mock('@/lib/hooks/useCrmActivities', () => ({ useCrmActivities: (...a: unknown[]) => mockActivities(...a) }))
vi.mock('@/lib/hooks/useCrmLeads', () => ({ useCrmLeads: (...a: unknown[]) => mockLeads(...a) , CRM_LEADS_MAX_ROWS: 5000 }))
const mockStatuses = vi.fn()
vi.mock('@/lib/hooks/useCrmLeadStatuses', () => ({ useCrmLeadStatuses: () => mockStatuses() }))
vi.mock('@/lib/hooks/useCrmOpportunityStages', () => ({
  useCrmOpportunityStages: () => ({
    stages: [
      { api_name: 'Proposal', label: '見積提出', sort_order: 40, is_closed: false, is_post_win: false },
      { api_name: 'Closed Won', label: '受注', sort_order: 100, is_closed: true, is_post_win: false },
    ],
  }),
}))
let ownersEmpty = false
vi.mock('@/lib/hooks/useCrmOwners', () => ({
  useCrmOwners: () => ownersEmpty ? { owners: [], ownerNameById: new Map() } : ({
    owners: [
      { id: 'u1', name: '山田' },
      { id: 'u2', name: '佐藤' },
    ],
    ownerNameById: new Map([
      ['u1', '山田'],
      ['u2', '佐藤'],
    ]),
  }),
}))

// 日本の 2026-12-04 に固定する（月末や UTC の日付境界で揺れないように）
const endOfMonth = '2026-12-20'

const opp = (over: Record<string, unknown>) => ({
  id: 'o1',
  name: '基幹刷新',
  stage_name: 'Proposal',
  is_closed: false,
  is_won: false,
  amount: 1_000_000,
  probability: 50,
  close_date: endOfMonth,
  owner_id: 'u1',
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  searchParamsValue = new URLSearchParams()
  ownersEmpty = false
  mockStatuses.mockReturnValue({ defaultStatus: { api_name: 'Open' } })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-04T03:00:00Z'))
  mockOpps.mockReturnValue({
    opportunities: [opp({ id: 'o1', name: '基幹刷新' }), opp({ id: 'o2', name: 'ToDo の無い商談', owner_id: 'u2', amount: 2_000_000, probability: 100 })],
    isPending: false,
  })
  mockActivities.mockReturnValue({
    openActivities: [
      { sobject: 'Task', what_opportunity_id: 'o1', is_closed: false, activity_date: endOfMonth, subject: '見積', owner_id: 'u1' },
    ],
    openPending: false,
    openLoadingError: false,
    openTruncated: false,
  })
  mockLeads.mockReturnValue({ leads: [] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('CrmDashboardClient', () => {
  it('数字・フェーズ別・要対応・担当者別を出す', () => {
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(within(screen.getByTestId('crm-dashboard-forecast')).getByText('¥2,500,000')).toBeInTheDocument()
    expect(within(screen.getByTestId('crm-dashboard-attention-count')).getByText('1 件')).toBeInTheDocument()
    expect(within(screen.getByTestId('crm-dashboard-stages')).getByText('見積提出')).toBeInTheDocument()
    expect(within(screen.getByTestId('crm-dashboard-attention')).getByText('ToDo の無い商談')).toBeInTheDocument()
    const owners = within(screen.getByTestId('crm-dashboard-owners'))
    expect(owners.getByText('佐藤')).toBeInTheDocument()
    expect(owners.getByText('山田')).toBeInTheDocument()
  })

  it('未完了の ToDo を読み終えるまでは、要対応の件数を出さない', () => {
    mockActivities.mockReturnValue({ openActivities: [], openPending: true, openLoadingError: false, openTruncated: false })
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(within(screen.getByTestId('crm-dashboard-attention-count')).getByText('…')).toBeInTheDocument()
    expect(screen.queryByText('ToDo の無い商談')).not.toBeInTheDocument()
  })

  it('リードがまだ届いていない間は、数字も「ありません」も出さない', () => {
    mockLeads.mockReturnValue({ leads: [], isPending: true })
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(within(screen.getByTestId('crm-dashboard-forecast')).getByText('…')).toBeInTheDocument()
    expect(screen.queryByText('対応が必要なものはありません')).not.toBeInTheDocument()
    expect(screen.queryByText('進行中の商談はありません')).not.toBeInTheDocument()
  })

  it('未完了の ToDo が上限で打ち切られたら、読み込み中ではなく断り書きを出す', () => {
    mockActivities.mockReturnValue({ openActivities: [], openPending: false, openLoadingError: false, openTruncated: true })
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(screen.getByText('ToDo を読み切れなかったため、商談の要対応は出していません')).toBeInTheDocument()
    expect(screen.queryByText('ToDo を読み込み中です')).not.toBeInTheDocument()
    expect(within(screen.getByTestId('crm-dashboard-attention-count')).getByText('—')).toBeInTheDocument()
  })

  it('担当者を選ぶと、その人の分だけになり、URL に残す', () => {
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    fireEvent.change(screen.getByLabelText('担当者'), { target: { value: 'u1' } })
    expect(within(screen.getByTestId('crm-dashboard-forecast')).getByText('¥500,000')).toBeInTheDocument()
    expect(replaceQuery).toHaveBeenCalledWith('owner', 'u1')
  })

  it('期間を切り替えると URL に残す（今月は既定なので消す）', () => {
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    fireEvent.click(screen.getByRole('button', { name: '今年' }))
    expect(replaceQuery).toHaveBeenLastCalledWith('period', 'year')
    fireEvent.click(screen.getByRole('button', { name: '今月' }))
    expect(replaceQuery).toHaveBeenLastCalledWith('period', null)
  })

  it('商談を読めなかったら、¥0 ではなく読めなかったと出す', () => {
    mockOpps.mockReturnValue({ opportunities: [], isPending: false, error: new Error('x') })
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(within(screen.getByTestId('crm-dashboard-won')).getByText('—')).toBeInTheDocument()
    expect(screen.getByText('営業のデータを読み込めませんでした。時間をおいて開き直してください')).toBeInTheDocument()
    expect(screen.queryByText('対応が必要なものはありません')).not.toBeInTheDocument()
    expect(screen.queryByText('進行中の商談はありません')).not.toBeInTheDocument()
  })

  it('ToDo を読み終えるまでは、担当者別の期限切れの ToDo を 0 件と出さない', () => {
    mockActivities.mockReturnValue({ openActivities: [], openPending: true, openLoadingError: false, openTruncated: false })
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(within(screen.getByTestId('crm-dashboard-owners')).queryByText('0 件')).not.toBeInTheDocument()
  })

  it('要対応が 8 件を超えたら、カードの中で残りを広げる（リードも含めて同じ絞り込みのまま）', () => {
    mockOpps.mockReturnValue({ opportunities: [], isPending: false })
    mockLeads.mockReturnValue({
      leads: Array.from({ length: 9 }, (_, i) => ({
        id: `l${i}`,
        name: `リード${i}`,
        company: null,
        status: 'Open',
        is_converted: false,
        owner_id: 'u1',
        created_at: '2026-11-01T00:00:00Z',
        updated_at: '2026-11-01T00:00:00Z',
      })),
      isPending: false,
    })
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(screen.queryByText('リード8')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'ほか 1 件を表示' }))
    expect(screen.getByText('リード8')).toBeInTheDocument()
  })

  it('候補に無い担当者が URL にあれば、全員として集計する', () => {
    searchParamsValue = new URLSearchParams('owner=unknown')
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(within(screen.getByTestId('crm-dashboard-forecast')).getByText('¥2,500,000')).toBeInTheDocument()
  })

  it('リードの状況を読めなかったら、「対応が必要なものはありません」と出さない', () => {
    mockOpps.mockReturnValue({ opportunities: [], isPending: false })
    mockStatuses.mockReturnValue({ defaultStatus: null, isPending: false, error: new Error('x') })
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(screen.queryByText('対応が必要なものはありません')).not.toBeInTheDocument()
    expect(screen.getByText('営業のデータを読み込めませんでした。時間をおいて開き直してください')).toBeInTheDocument()
  })

  it('担当者の候補が空でも、URL の担当者で絞って ¥0 にしない', () => {
    ownersEmpty = true
    searchParamsValue = new URLSearchParams('owner=unknown')
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(within(screen.getByTestId('crm-dashboard-forecast')).getByText('¥2,500,000')).toBeInTheDocument()
  })

  it('商談が取得の上限に達したら、上限までの集計だと断る', () => {
    mockOpps.mockReturnValue({ opportunities: [opp({})], isPending: false, truncated: true })
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(screen.getByText(/件数が多いため、商談は最初の 10,000 件だけで集計しています/)).toBeInTheDocument()
  })

  it('フェーズの合計がマイナスでも空欄にせず出す', () => {
    mockOpps.mockReturnValue({
      opportunities: [opp({ id: 'a', amount: 100_000 }), opp({ id: 'b', amount: -150_000 })],
      isPending: false,
    })
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    expect(within(screen.getByTestId('crm-dashboard-stages')).getByText(/-50,000/)).toBeInTheDocument()
  })

  it('要対応の行を押すと、その商談を Inspector で開く', () => {
    render(<CrmDashboardClient orgId="o" spaceId="s" />)
    fireEvent.click(screen.getByRole('button', { name: /ToDo の無い商談/ }))
    expect(mockInspector).toHaveBeenLastCalledWith(expect.objectContaining({ selection: { kind: 'opportunity', id: 'o2' } }))
  })
})
