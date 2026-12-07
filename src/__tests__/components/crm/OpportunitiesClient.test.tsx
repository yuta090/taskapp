import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, waitFor, act, cleanup } from '@testing-library/react'
import { OpportunitiesClient } from '@/app/(internal)/[orgId]/project/[spaceId]/crm/opportunities/OpportunitiesClient'
import { todo } from './activityFixtures'
import { toast } from 'sonner'
import type { CrmAccount, CrmActivity, CrmContact, CrmOpportunity, CrmOpportunityContactRole, CrmOpportunityStage } from '@/types/database'
import { parseCsv } from '@/lib/crm/csv'

/**
 * 商談タブ（一覧 + Inspector）。
 * 列は 商談名 → 取引先 → フェーズ → 完了予定日 → 金額（Portal と同じ並び）、そのあとに 担当・更新。
 * 見方は 5 つ（既定は「未完了すべて」）。受注・失注は直近 90 日に更新されたものだけ。
 * 作成は上の 1 行（商談名 + 取引先を選んで Enter）。見るだけの人には作成欄も入力欄も出さない。
 */

const ME = 'u-me'

const mockPerms = vi.fn()
const mockMine = vi.fn()
const mockAccounts = vi.fn()
const mockContacts = vi.fn()
const mockOpps = vi.fn()
const mockRoles = vi.fn()
const mockStages = vi.fn()
const mockActivities = vi.fn()
const mockTaskStatuses = vi.fn()
const mockSpaceAccess = vi.fn()
const mockMembers = vi.fn()
const setInspector = vi.fn()
const createOpportunity = vi.fn()
const updateOpportunity = vi.fn()
const deleteOpportunity = vi.fn()
const createTodo = vi.fn()
const createEvent = vi.fn()
const roleOps = { addRole: vi.fn(), setRole: vi.fn(), setPrimary: vi.fn(), removeRole: vi.fn() }
const searchParamsRef = { current: new URLSearchParams() }

vi.mock('@/lib/hooks/useCrmPermissions', () => ({ useCrmPermissions: (...a: unknown[]) => mockPerms(...a) }))
vi.mock('@/lib/hooks/useCrmAccess', () => ({
  useCrmAccessMine: (...a: unknown[]) => mockMine(...a),
  useCrmSpaceAccess: (...a: unknown[]) => mockSpaceAccess(...a),
  selectMyAccess: (rows: Array<{ space_id: string; can_write: boolean }>, spaceId: string) => {
    const r = rows.find((x) => x.space_id === spaceId)
    return { canRead: !!r, canWrite: !!r?.can_write }
  },
}))
vi.mock('@/lib/hooks/useCrmAccounts', () => ({
  useCrmAccounts: (...a: unknown[]) => mockAccounts(...a),
  // 一覧の外の取引先を 1 件だけ読むフック（この画面のテストでは使わない）
  useCrmAccountById: () => ({ account: null, isPending: false }),
}))
vi.mock('@/lib/hooks/useCrmContacts', () => ({
  useCrmContacts: (...a: unknown[]) => mockContacts(...a),
  CRM_CONTACTS_MAX_ROWS: 10000,
}))
vi.mock('@/lib/hooks/useCrmOpportunities', () => ({
  useCrmOpportunities: (...a: unknown[]) => mockOpps(...a),
  CRM_OPPORTUNITIES_MAX_ROWS: 10000,
}))
vi.mock('@/lib/hooks/useCrmOpportunityContactRoles', () => ({ useCrmOpportunityContactRoles: (...a: unknown[]) => mockRoles(...a) }))
// 取引先とプロジェクトの結びつき・space の一覧（取引先・商談の Inspector の「プロジェクト」の節だけが使う。この画面の対象ではないので空で足りる）
vi.mock('@/lib/hooks/useCrmAccountProjects', () => ({
  useCrmAccountProjects: () => ({
    links: [],
    pendingIds: new Set<string>(),
    isPending: false,
    isLoadingError: false,
    error: null,
    linkProject: vi.fn(),
    unlinkProject: vi.fn(),
    createProjectAndLink: vi.fn(),
  }),
}))
vi.mock('@/lib/hooks/useUserSpaces', () => ({ useUserSpaces: () => ({ spaces: [] }) }))
vi.mock('@/lib/hooks/useCrmOpportunityStages', () => ({ useCrmOpportunityStages: (...a: unknown[]) => mockStages(...a) }))
// 上限を超えた space のサーバー検索（通信はしない。呼ばれ方と、返す結果をテストが決める）
const searchCalls: Array<{ kind: string; query: string; enabled: boolean; accountIds?: readonly string[] }> = []
const searchState: { data: unknown[] | undefined; hasMore: boolean } = { data: undefined, hasMore: false }
vi.mock('@/lib/hooks/useCrmServerSearch', () => ({
  useCrmServerSearch: (
    kind: string,
    _spaceId: string,
    query: string,
    { enabled, accountIds }: { enabled: boolean; accountIds?: readonly string[] }
  ) => {
    searchCalls.push({ kind, query, enabled, accountIds })
    return {
      data: enabled ? searchState.data : undefined,
      hasMore: enabled ? searchState.hasMore : false,
      isPlaceholderData: false,
      isFetching: false,
      isError: false,
    }
  },
}))
vi.mock('@/lib/hooks/useCrmActivities', () => ({
  useCrmActivities: (...a: unknown[]) => mockActivities(...a),
  CRM_OPEN_ACTIVITIES_MAX_ROWS: 10000,
}))
vi.mock('@/lib/hooks/useCrmTaskStatuses', () => ({ useCrmTaskStatuses: (...a: unknown[]) => mockTaskStatuses(...a) }))
// リード（Inspector がリードのパネルを出すときだけ使う。この画面の対象ではないので空で足りる）
vi.mock('@/lib/hooks/useCrmLeads', () => ({
  useCrmLeads: () => ({
    leads: [],
    convertedLeads: [],
    isPending: false,
    isLoadingError: false,
    error: null,
    truncated: false,
    createLead: vi.fn(),
    updateLead: vi.fn(),
    deleteLead: vi.fn(),
    convertLead: vi.fn(),
  }),
}))
vi.mock('@/lib/hooks/useCrmCustomFieldDefs', () => ({
  useCrmCustomFieldDefs: () => ({ defs: [], defsOf: () => [], isPending: false, isLoadingError: false, error: null }),
  useCrmCustomFieldDefsLoader: () => async () => [],
}))
vi.mock('@/lib/hooks/useCrmCustomFieldValue', () => ({ useCrmCustomFieldValue: () => vi.fn() }))
vi.mock('@/lib/hooks/useCrmLeadStatuses', () => ({
  useCrmLeadStatuses: () => ({
    statuses: [],
    defaultStatus: null,
    convertedStatus: null,
    statusLabels: new Map(),
    isPending: false,
    isLoadingError: false,
    error: null,
  }),
}))
vi.mock('@/lib/hooks/useSpaceMembers', () => ({ useSpaceMembers: (...a: unknown[]) => mockMembers(...a) }))
vi.mock('@/components/layout/AppShell', () => ({ useInspector: () => ({ setInspector }) }))
const mockSavedViews = vi.hoisted(() => ({ views: [] as unknown[] }))
vi.mock('@/lib/hooks/useCrmSavedViews', () => ({
  useCrmSavedViews: () => ({ views: mockSavedViews.views, createView: vi.fn(), updateViewFilters: vi.fn(), deleteView: vi.fn() }),
}))
vi.mock('next/navigation', () => ({ useSearchParams: () => searchParamsRef.current }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
// jsdom には高さが無く、仮想化すると 1 行も描かれない。ここでは全行を描く
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 44,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ key: index, index, start: index * 44, size: 44 })),
    measure: () => {},
  }),
}))

function acc(over: Partial<CrmAccount> & { id: string; name: string }): CrmAccount {
  return {
    space_id: 's1',
    org_id: 'o1',
    sf_id: null,
    custom_fields: {},
    created_by: ME,
    updated_by: ME,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    name_kana: null,
    type: null,
    industry: null,
    rating: null,
    phone: null,
    phone_digits: null,
    website: null,
    account_number: null,
    account_source: null,
    corporate_number: null,
    annual_revenue: null,
    number_of_employees: null,
    parent_id: null,
    billing_postal_code: null,
    billing_state: null,
    billing_city: null,
    billing_street: null,
    billing_country: null,
    description: '',
    owner_id: null,
    archived_at: null,
    ...over,
  }
}

function opp(over: Partial<CrmOpportunity> & { id: string; name: string }): CrmOpportunity {
  return {
    space_id: 's1',
    org_id: 'o1',
    sf_id: null,
    custom_fields: {},
    created_by: ME,
    updated_by: ME,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    account_id: 'a1',
    stage_name: 'quote',
    amount: null,
    close_date: '2026-12-20',
    probability: 50,
    forecast_category: 'Pipeline',
    is_closed: false,
    is_won: false,
    type: null,
    lead_source: null,
    next_step: null,
    description: '',
    owner_id: null,
    ...over,
  }
}

function stage(over: Partial<CrmOpportunityStage> & { api_name: string; label: string; sort_order: number }): CrmOpportunityStage {
  return {
    id: `st-${over.api_name}`,
    space_id: 's1',
    org_id: 'o1',
    created_by: null,
    updated_by: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    is_active: true,
    is_closed: false,
    is_won: false,
    is_post_win: false,
    is_default: false,
    default_probability: 50,
    forecast_category: 'Pipeline',
    ...over,
  }
}

const STAGES: CrmOpportunityStage[] = [
  stage({ api_name: 'quote', label: '見積提出', sort_order: 10, is_default: true }),
  stage({ api_name: 'procedure', label: '契約手続き', sort_order: 20, is_post_win: true }),
  stage({ api_name: 'won', label: '受注', sort_order: 30, is_closed: true, is_won: true }),
  stage({ api_name: 'lost', label: '失注', sort_order: 40, is_closed: true }),
]

const ACCOUNTS: CrmAccount[] = [acc({ id: 'a1', name: '株式会社アルファ' }), acc({ id: 'a2', name: 'ベータ商事' })]
const OPPS: CrmOpportunity[] = [
  opp({ id: 'p1', name: '基幹刷新', account_id: 'a1', stage_name: 'quote', amount: 3000000, close_date: '2026-12-20', owner_id: 'u-yamada' }),
  opp({ id: 'p2', name: '保守契約', account_id: 'a2', stage_name: 'procedure', amount: 500000, close_date: '2027-01-15', owner_id: ME, next_step: '契約書の確認' }),
  opp({ id: 'p3', name: '受注した案件', stage_name: 'won', is_closed: true, is_won: true, updated_at: '2026-11-20T00:00:00Z' }),
  opp({ id: 'p4', name: '失注した案件', stage_name: 'lost', is_closed: true, updated_at: '2026-11-25T00:00:00Z' }),
  opp({ id: 'p5', name: '昔の受注', stage_name: 'won', is_closed: true, is_won: true, updated_at: '2026-05-01T00:00:00Z' }),
]

function setup(
  opts: {
    canWrite?: boolean
    canManage?: boolean
    opps?: CrmOpportunity[]
    stages?: CrmOpportunityStage[]
    accounts?: CrmAccount[]
    pending?: boolean
    truncated?: boolean
    activities?: CrmActivity[]
    /** 未完了の ToDo だけの一覧（既定は activities の未完了の Task。全件とは別に読む） */
    openActivities?: CrmActivity[]
    openPending?: boolean
    openLoadingError?: boolean
    openTruncated?: boolean
    contacts?: CrmContact[]
    roles?: CrmOpportunityContactRole[]
  } = {}
) {
  const { canWrite = true, canManage = false, opps = OPPS, accounts = ACCOUNTS, pending = false, truncated = false, activities = [] } = opts
  const {
    openActivities = activities.filter((a) => a.sobject === 'Task' && !a.is_closed),
    openPending = false,
    openLoadingError = false,
    openTruncated = false,
  } = opts
  mockPerms.mockReturnValue({ enabledForOrg: true, canManage, meId: ME })
  mockMine.mockReturnValue({ rows: [{ space_id: 's1', can_write: canWrite }], isPending: false, isLoadingError: false })
  mockAccounts.mockReturnValue({
    accounts,
    isPending: false,
    isLoadingError: false,
    error: null,
    truncated: false,
    createAccount: vi.fn(),
    updateAccount: vi.fn(),
    archiveAccount: vi.fn(),
    deleteAccount: vi.fn(),
  })
  mockContacts.mockReturnValue({
    contacts: opts.contacts ?? [],
    isPending: false,
    isLoadingError: false,
    error: null,
    truncated: false,
    createContact: vi.fn(),
    updateContact: vi.fn(),
    deleteContact: vi.fn(),
  })
  mockRoles.mockReturnValue({
    roles: opts.roles ?? [],
    isPending: false,
    isLoadingError: false,
    error: null,
    ...roleOps,
  })
  mockOpps.mockReturnValue({
    opportunities: opps,
    isPending: pending,
    isLoadingError: false,
    error: null,
    truncated,
    createOpportunity,
    updateOpportunity,
    deleteOpportunity,
  })
  mockActivities.mockReturnValue({
    activities,
    isPending: false,
    isLoadingError: false,
    error: null,
    truncated: false,
    openActivities,
    openPending,
    openLoadingError,
    openTruncated,
    createTodo,
    createEvent,
    updateActivity: vi.fn(),
    deleteActivity: vi.fn(),
  })
  mockTaskStatuses.mockReturnValue({
    statuses: [],
    defaultStatus: null,
    closedStatus: null,
    statusLabels: new Map([['not_started', '未着手']]),
    isPending: false,
    isLoadingError: false,
    error: null,
  })
  const stagesList = opts.stages ?? STAGES
  mockStages.mockReturnValue({ stages: stagesList, activeStages: stagesList, isPending: false, isLoadingError: false, error: null })
  mockSpaceAccess.mockReturnValue({
    rows: [
      { space_id: 's1', org_id: 'o1', user_id: ME, can_write: true },
      { space_id: 's1', org_id: 'o1', user_id: 'u-yamada', can_write: false },
    ],
    isPending: false,
  })
  mockMembers.mockReturnValue({
    members: [
      { id: ME, displayName: '田中', avatarUrl: null, role: 'admin' },
      { id: 'u-yamada', displayName: '山田', avatarUrl: null, role: 'editor' },
    ],
    isPending: false,
  })
  return render(<OpportunitiesClient orgId="o1" spaceId="s1" />)
}

function lastInspector(): React.ReactNode {
  const calls = setInspector.mock.calls
  return calls[calls.length - 1]?.[0] ?? null
}

const idsShown = () => OPPS.filter((o) => screen.queryByTestId(`crm-opportunity-row-${o.id}`)).map((o) => o.id)

beforeEach(() => {
  vi.clearAllMocks()
  // 並べ方はブラウザの URL を正本に読むので、前のテストで書いた ?sort= を消す
  window.history.replaceState(null, '', '/')
  searchCalls.length = 0
  searchState.data = undefined
  searchState.hasMore = false
  // 受注・失注の「直近 90 日」を決めるため、今日を固定する（日本の 2026-12-04 昼）
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-04T03:00:00Z') })
  searchParamsRef.current = new URLSearchParams()
  createOpportunity.mockImplementation(async () => OPPS[0])
  updateOpportunity.mockResolvedValue(undefined)
  deleteOpportunity.mockResolvedValue(undefined)
  createTodo.mockImplementation(async (input: { subject: string }) => todo({ id: 'new-todo', subject: input.subject }))
  for (const fn of Object.values(roleOps)) fn.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('OpportunitiesClient — 一覧', () => {
  it('見出しは 商談名 → 取引先 → フェーズ → 完了予定日 → 金額（Portal と同じ並び）→ 担当 → 更新', () => {
    setup()
    const headers = within(screen.getByTestId('crm-opportunities-header'))
      .getAllByText(/./)
      .map((el) => el.textContent)
    expect(headers).toEqual(['商談名', '取引先', 'フェーズ', '完了予定日', '金額', '担当', '更新'])
  })

  it('行に 商談名・取引先・フェーズ（表示名）・完了予定日・金額・担当・更新日（日本時間）を出す', () => {
    // 次の ToDo がある商談（抜け漏れのバッジが出ない）で、列だけを確かめる
    setup({ activities: [todo({ id: 't0', what_opportunity_id: 'p1', activity_date: '2026-12-10' })] })
    const cells = within(screen.getByTestId('crm-opportunity-row-p1'))
      .getAllByText(/./)
      .map((el) => el.textContent)
    expect(cells).toEqual(['基幹刷新', '株式会社アルファ', '見積提出', '2026/12/20', '¥3,000,000', '山田', '12/01'])
  })

  it('既定は「未完了すべて」。受注・失注は出さない', () => {
    setup()
    expect(idsShown()).toEqual(['p1', 'p2'])
    expect(screen.getByRole('button', { name: /未完了すべて/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('件数と金額の合計を出す（見えている行の分）', () => {
    setup()
    expect(screen.getByText('2 件 / 合計 ¥3,500,000')).toBeInTheDocument()
  })

  it('見方ボタンに件数を添える', () => {
    setup()
    expect(screen.getByRole('button', { name: '未完了すべて 2' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '受注前の進行中 1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '受注後の手続き中 1' })).toBeInTheDocument()
    // 昔の受注（90 日より前）は数えない
    expect(screen.getByRole('button', { name: '受注 1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '失注 1' })).toBeInTheDocument()
  })

  it('見方を切り替える', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: /受注前の進行中/ }))
    expect(idsShown()).toEqual(['p1'])
    fireEvent.click(screen.getByRole('button', { name: /受注後の手続き中/ }))
    expect(idsShown()).toEqual(['p2'])
    fireEvent.click(screen.getByRole('button', { name: /^受注 \d/ }))
    expect(idsShown()).toEqual(['p3'])
    fireEvent.click(screen.getByRole('button', { name: /失注/ }))
    expect(idsShown()).toEqual(['p4'])
  })

  it('URL の ?view= で開いた見方から始める', () => {
    searchParamsRef.current = new URLSearchParams('view=lost')
    setup()
    expect(idsShown()).toEqual(['p4'])
  })

  it('検索は手元の全件に対して。商談名・取引先名・次のステップで絞れる', () => {
    setup()
    const box = screen.getByRole('searchbox', { name: '商談を絞り込む' })
    fireEvent.change(box, { target: { value: '基幹' } })
    expect(idsShown()).toEqual(['p1'])
    fireEvent.change(box, { target: { value: 'ベータ' } })
    expect(idsShown()).toEqual(['p2'])
    fireEvent.change(box, { target: { value: '契約書' } })
    expect(idsShown()).toEqual(['p2'])
  })

  it('担当の絞り込み: 自分・全員・担当者', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '自分' }))
    expect(idsShown()).toEqual(['p2'])
    fireEvent.click(screen.getByRole('button', { name: '全員' }))
    expect(idsShown()).toEqual(['p1', 'p2'])
    fireEvent.change(screen.getByRole('combobox', { name: '担当者を選ぶ' }), { target: { value: 'u-yamada' } })
    expect(idsShown()).toEqual(['p1'])
  })

  it('初めて読み込む間だけ骨組みを出す', () => {
    const { unmount } = setup({ pending: true, opps: [] })
    expect(screen.getByTestId('crm-opportunities-skeleton')).toBeInTheDocument()
    unmount()
    setup()
    expect(screen.queryByTestId('crm-opportunities-skeleton')).toBeNull()
  })

  it('1 件も無いときは作り方を案内し、絞り込みで 0 件になったらそう伝える', () => {
    const { unmount } = setup({ opps: [] })
    expect(screen.getByText(/商談がまだありません/)).toBeInTheDocument()
    unmount()
    setup()
    fireEvent.change(screen.getByRole('searchbox', { name: '商談を絞り込む' }), { target: { value: 'ぜんぜん無い' } })
    expect(screen.getByText('条件に合う商談はありません')).toBeInTheDocument()
  })

  it('上限で打ち切ったときは、そう伝える', () => {
    setup({ truncated: true })
    expect(screen.getByText(/10,000 件までを表示しています/)).toBeInTheDocument()
  })
})

// 画面に出ている行の並び（DOM の順）
const domRowIds = () =>
  screen.queryAllByTestId(/^crm-opportunity-row-/).map((el) => (el.getAttribute('data-testid') ?? '').replace('crm-opportunity-row-', ''))

describe('OpportunitiesClient — 見出しで並べ替え', () => {
  it('並べ替えなしのときは、読み込んだ順のまま', () => {
    setup()
    expect(domRowIds()).toEqual(['p1', 'p2'])
  })

  it('金額の見出しを押すと大きい順（既定は降順）で並び、もう一度押すと小さい順。金額なしは末尾。URL にも残る', () => {
    setup({
      opps: [
        opp({ id: 'n', name: '金額なし', amount: null }),
        opp({ id: 's', name: '小', amount: 500000 }),
        opp({ id: 'b', name: '大', amount: 3000000 }),
      ],
    })
    fireEvent.click(screen.getByTestId('crm-sort-amount'))
    expect(domRowIds()).toEqual(['b', 's', 'n'])
    expect(window.location.search).toContain('sort=-amount')
    fireEvent.click(screen.getByTestId('crm-sort-amount'))
    expect(domRowIds()).toEqual(['s', 'b', 'n'])
    expect(window.location.search).toContain('sort=amount')
  })

  it('並び順（sort_order）が同じフェーズどうしも、設定画面と同じ順（取得した並び）で分かれる', () => {
    // 設定画面は sort_order, api_name の順。procedure < quote なので、同じ 10 なら 契約手続き → 見積提出
    const tied = [
      { ...STAGES[1], sort_order: 10 },
      { ...STAGES[0], sort_order: 10 },
    ]
    setup({ opps: [OPPS[0], OPPS[1]], stages: tied })
    fireEvent.click(screen.getByTestId('crm-sort-stage'))
    expect(domRowIds()).toEqual(['p2', 'p1'])
  })

  it('フェーズの見出しは選択肢の並び順（見積提出 → 契約手続き）で並び、もう一度押すと逆になる', () => {
    setup({ opps: [OPPS[1], OPPS[0]] })
    fireEvent.click(screen.getByTestId('crm-sort-stage'))
    expect(domRowIds()).toEqual(['p1', 'p2'])
    fireEvent.click(screen.getByTestId('crm-sort-stage'))
    expect(domRowIds()).toEqual(['p2', 'p1'])
  })

  it('見出しのボタンに、並べている向きを伝える aria-label が付く', () => {
    setup()
    expect(screen.getByRole('button', { name: '金額で並べ替え' })).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('crm-sort-amount'))
    expect(screen.getByRole('button', { name: '金額（降順で並べています）' })).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('crm-sort-amount'))
    expect(screen.getByRole('button', { name: '金額（昇順で並べています）' })).toBeInTheDocument()
    expect(screen.getByTestId('crm-opportunities-header')).not.toHaveAttribute('role')
  })

  it('並べ替えても件数と合計は変わらない', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-sort-amount'))
    expect(screen.getByText('2 件 / 合計 ¥3,500,000')).toBeInTheDocument()
  })

  it('?sort= の URL から開くと、その順で出る', () => {
    window.history.replaceState(null, '', '/?sort=amount')
    setup()
    expect(domRowIds()).toEqual(['p2', 'p1'])
    expect(screen.getByTestId('crm-sort-amount').getAttribute('aria-label')).toContain('昇順で並べています')
    // 表の親が無い role="row" は読み上げを誤らせるので付けない
    expect(document.querySelector('[role="row"], [role="columnheader"]')).toBeNull()
  })

  it('知らない列名の ?sort= は無視して、読み込んだ順', () => {
    window.history.replaceState(null, '', '/?sort=bogus')
    setup()
    expect(domRowIds()).toEqual(['p1', 'p2'])
  })
})

describe('OpportunitiesClient — 作成（上の 1 行）', () => {
  function fill(name: string, accountQuery?: string, accountName?: string) {
    const input = screen.getByRole('textbox', { name: '商談名を入力' })
    fireEvent.change(input, { target: { value: name } })
    if (accountQuery) {
      const picker = screen.getByRole('combobox', { name: '取引先を選ぶ' })
      fireEvent.focus(picker)
      fireEvent.change(picker, { target: { value: accountQuery } })
      fireEvent.mouseDown(screen.getByRole('option', { name: accountName }))
    }
    return input
  }

  it('商談名を打って取引先を選び、Enter で作る。担当は自分。入力欄は空に戻り、Inspector が開く', async () => {
    setup()
    const input = fill('  新規の商談  ', 'アルファ', '株式会社アルファ')
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
    })
    expect(createOpportunity).toHaveBeenCalledWith({ name: '新規の商談', account_id: 'a1', owner_id: ME })
    expect(input).toHaveValue('')
    await waitFor(() => expect(lastInspector()).not.toBeNull())
  })

  it('取引先が未選択の Enter では作らず、取引先の欄へ進める', () => {
    setup()
    const input = fill('新規')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(createOpportunity).not.toHaveBeenCalled()
    expect(screen.getByRole('combobox', { name: '取引先を選ぶ' })).toHaveFocus()
    expect(screen.getByText('取引先を選んでください')).toBeInTheDocument()
  })

  it('商談名が空のまま Enter・日本語の変換を確定する Enter では作らない', () => {
    setup()
    fireEvent.keyDown(screen.getByRole('textbox', { name: '商談名を入力' }), { key: 'Enter' })
    const input = fill('しんき', 'アルファ', '株式会社アルファ')
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(createOpportunity).not.toHaveBeenCalled()
  })

  it('作成に失敗したら、入力した商談名と取引先を戻す', async () => {
    createOpportunity.mockRejectedValueOnce(new Error('boom'))
    setup()
    const input = fill('失敗', 'アルファ', '株式会社アルファ')
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
    })
    await waitFor(() => expect(input).toHaveValue('失敗'))
    expect(screen.getByRole('combobox', { name: '取引先を選ぶ' })).toHaveValue('株式会社アルファ')
  })

  it('取引先がまだ 1 件も無いときは、先に取引先を作るよう案内する', () => {
    setup({ accounts: [] })
    expect(screen.getByText(/先に「取引先」タブで取引先を作ってください/)).toBeInTheDocument()
  })
})

describe('OpportunitiesClient — 見るだけの人', () => {
  it('作成欄を出さない。案内も出さない', () => {
    const { unmount } = setup({ canWrite: false })
    expect(screen.queryByRole('textbox', { name: '商談名を入力' })).toBeNull()
    expect(screen.getByTestId('crm-opportunity-row-p1')).toBeInTheDocument()
    unmount()
    setup({ canWrite: false, opps: [] })
    expect(screen.queryByText(/上の欄に商談名を入れて/)).toBeNull()
  })

  it('行を押すと Inspector に出るが、入力欄は無い', () => {
    setup({ canWrite: false })
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-opportunity-inspector')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
  })
})

describe('OpportunitiesClient — Inspector', () => {
  it('行を押すと、右の Inspector にその商談が出る（編集できる人は入力欄つき）', () => {
    setup()
    expect(lastInspector()).toBeNull()
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p2'))
    render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('商談名')).toHaveValue('保守契約')
  })

  it('Inspector で直すと updateOpportunity を呼ぶ', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p2'))
    render(<>{lastInspector()}</>)
    const next = screen.getByLabelText('次のステップ')
    fireEvent.change(next, { target: { value: '見積を送る' } })
    fireEvent.blur(next)
    expect(updateOpportunity).toHaveBeenCalledWith('p2', { next_step: '見積を送る' })
  })

  it('消せるのは、編集できて、付ける権限もある人だけ。消したら Inspector を閉じる', async () => {
    const { unmount } = setup({ canManage: false })
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p2'))
    render(<>{lastInspector()}</>)
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
    unmount()

    setup({ canManage: true })
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p2'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '削除する' }))
    })
    expect(deleteOpportunity).toHaveBeenCalledWith('p2')
    await waitFor(() => expect(lastInspector()).toBeNull())
  })

  it('閉じるを押すと Inspector を閉じる', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }))
    expect(lastInspector()).toBeNull()
  })

  it('画面を離れるとき、Inspector を空にする', () => {
    const { unmount } = setup()
    unmount()
    expect(lastInspector()).toBeNull()
  })

  it('URL の ?opportunity= で開いた行を Inspector に出す', () => {
    searchParamsRef.current = new URLSearchParams('opportunity=p1')
    setup()
    render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('商談名')).toHaveValue('基幹刷新')
  })
})

describe('OpportunitiesClient — 取引先との行き来', () => {
  it('取引先の名前を押すと、画面を移らず Inspector が取引先に替わり（商談の節に出る）、「← 基幹刷新」で戻れる', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    const oppView = render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '株式会社アルファ' }))
    oppView.unmount()

    const accountView = render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-account-inspector')).toBeInTheDocument()
    expect(screen.getByText('商談 (4)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '← 基幹刷新' }))
    accountView.unmount()

    render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-opportunity-inspector')).toBeInTheDocument()
    expect(screen.getByLabelText('商談名')).toHaveValue('基幹刷新')
  })
})

describe('OpportunitiesClient — 抜け漏れ（要対応）', () => {
  // 今日は日本の 2026-12-04。p1 は期限切れの ToDo あり、p6 は ToDo が無く完了予定日も過ぎている
  const P6 = opp({ id: 'p6', name: '放置された案件', account_id: 'a1', stage_name: 'quote', close_date: '2026-11-30', owner_id: ME })
  const OPPS_WITH_P6 = [...OPPS, P6]
  const ACTIVITIES = [todo({ id: 't1', subject: '見積もりを送る', what_opportunity_id: 'p1', activity_date: '2026-12-01' })]

  function setupFollowUp(over: Parameters<typeof setup>[0] = {}) {
    return setup({ opps: OPPS_WITH_P6, activities: ACTIVITIES, ...over })
  }

  const tile = (label: string) => within(screen.getByRole('region', { name: '対応が必要な商談の件数' })).getByText(label).parentElement as HTMLElement

  it('3 つのタイルに、Portal と同じ文言と順で件数を出す', () => {
    setupFollowUp()
    const region = screen.getByRole('region', { name: '対応が必要な商談の件数' })
    const labels = within(region)
      .getAllByText(/ToDo|完了予定日/)
      .map((e) => e.textContent)
    expect(labels).toEqual(['期限切れの ToDo あり', '次の ToDo が未設定', '完了予定日を過ぎている'])
    expect(tile('期限切れの ToDo あり')).toHaveTextContent('1件')
    expect(tile('次の ToDo が未設定')).toHaveTextContent('1件')
    expect(tile('完了予定日を過ぎている')).toHaveTextContent('1件')
  })

  it('受注・失注の見方ではタイルを出さない', () => {
    setupFollowUp()
    fireEvent.click(screen.getByRole('button', { name: /^受注 \d/ }))
    expect(screen.queryByRole('region', { name: '対応が必要な商談の件数' })).toBeNull()
  })

  it('行に、その商談の抜け漏れのバッジを出す。何も無い商談には出さない', () => {
    setupFollowUp()
    const p1 = within(screen.getByTestId('crm-opportunity-row-p1'))
    expect(p1.getByText('期限切れのToDoあり')).toBeInTheDocument()
    expect(p1.queryByText('次のToDoが未設定')).toBeNull()
    const p6 = within(screen.getByTestId('crm-opportunity-row-p6'))
    expect(p6.getByText('次のToDoが未設定')).toBeInTheDocument()
    expect(p6.getByText('完了予定日を過ぎています')).toBeInTheDocument()
    expect(within(screen.getByTestId('crm-opportunity-row-p2')).queryByRole('list', { name: '対応の注意点' })).toBeNull()
  })

  it('「表示: すべて / 要対応のみ」で、抜け漏れのある商談だけに絞れる', () => {
    setupFollowUp()
    expect(screen.getByRole('button', { name: 'すべて' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: '要対応のみ' }))
    expect(screen.getByRole('button', { name: '要対応のみ' })).toHaveAttribute('aria-pressed', 'true')
    expect(idsShownWith(['p1', 'p2', 'p6'])).toEqual(['p1', 'p6'])
    fireEvent.click(screen.getByRole('button', { name: 'すべて' }))
    expect(idsShownWith(['p1', 'p2', 'p6'])).toEqual(['p1', 'p2', 'p6'])
  })

  it('タイルの件数は「要対応のみ」にしても変わらない（絞る前の件数）', () => {
    setupFollowUp()
    fireEvent.click(screen.getByRole('button', { name: '要対応のみ' }))
    expect(tile('期限切れの ToDo あり')).toHaveTextContent('1件')
  })

  it('保存した見方を選ぶと、状況・要対応・並べ方を当て、見方に無い担当は既定（全員）に戻す', () => {
    mockSavedViews.views = [
      { id: 'v1', name: '要対応の受注', sobject: 'Opportunity', filters: { view: 'won', attention: 'only', sort: '-amount' } },
    ]
    searchParamsRef.current = new URLSearchParams('owner=me')
    window.history.replaceState(null, '', '/?owner=me')
    setupFollowUp()
    fireEvent.click(screen.getByRole('button', { name: /見方/ }))
    fireEvent.click(screen.getByRole('button', { name: '要対応の受注' }))
    expect(screen.getByRole('button', { name: /^受注 \d/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '要対応のみ' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '全員' })).toHaveAttribute('aria-pressed', 'true')
    const q = new URLSearchParams(window.location.search)
    expect(q.get('view')).toBe('won')
    expect(q.get('attention')).toBe('only')
    expect(q.get('sort')).toBe('-amount')
    expect(q.get('owner')).toBeNull()
    // 当てたあとは、一覧の条件と同じ見方としてボタンに名前が出る
    expect(screen.getByRole('button', { name: /要対応の受注（見方）/ })).toBeTruthy()
    mockSavedViews.views = []
  })

  it('URL の ?attention=only で開いた絞り込みから始める', () => {
    searchParamsRef.current = new URLSearchParams('attention=only')
    setupFollowUp()
    expect(idsShownWith(['p1', 'p2', 'p6'])).toEqual(['p1', 'p6'])
  })

  it('未完了の ToDo を読み込む間は、抜け漏れを出さない（全部「ToDo なし」と誤って出さない）', () => {
    setupFollowUp({ openActivities: [], openPending: true })
    expect(screen.queryByRole('region', { name: '対応が必要な商談の件数' })).toBeNull()
    expect(screen.queryByRole('list', { name: '対応の注意点' })).toBeNull()
  })

  it('未完了の ToDo を読めなかったときも、抜け漏れは出さない', () => {
    setupFollowUp({ openActivities: [], openLoadingError: true })
    expect(screen.queryByRole('region', { name: '対応が必要な商談の件数' })).toBeNull()
    expect(screen.queryByRole('list', { name: '対応の注意点' })).toBeNull()
  })

  it('判定は未完了の ToDo の一覧（全件とは別）を使う。useCrmActivities には withOpen を渡す', () => {
    // 全件には無いが、未完了の一覧にはある（古い未完了の ToDo）→ p1 は期限切れ
    setupFollowUp({ activities: [], openActivities: [todo({ id: 'old', subject: '古い', what_opportunity_id: 'p1', activity_date: '2026-12-01' })] })
    expect(within(screen.getByTestId('crm-opportunity-row-p1')).getByText('期限切れのToDoあり')).toBeInTheDocument()
    expect(mockActivities).toHaveBeenCalledWith(expect.objectContaining({ withOpen: true }))
  })

  it('全件に未完了があっても、未完了の一覧に無ければ使わない（判定の材料は未完了の一覧だけ）', () => {
    setupFollowUp({ activities: ACTIVITIES, openActivities: [] })
    expect(within(screen.getByTestId('crm-opportunity-row-p1')).getByText('次のToDoが未設定')).toBeInTheDocument()
  })

  it('未完了の ToDo が上限で打ち切られたときは、タイルもバッジも出さず、判定できない旨を伝える。「要対応のみ」でも一覧を空にしない', () => {
    setupFollowUp({ openTruncated: true })
    expect(screen.queryByRole('region', { name: '対応が必要な商談の件数' })).toBeNull()
    expect(screen.queryByRole('list', { name: '対応の注意点' })).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('未完了の ToDo が 10,000 件を超えているため、対応が必要な商談は判定できません')
    fireEvent.click(screen.getByRole('button', { name: '要対応のみ' }))
    expect(idsShownWith(['p1', 'p2', 'p6'])).toEqual(['p1', 'p2', 'p6'])
  })

  it('打ち切られていなければ、判定できない旨は出さない', () => {
    setupFollowUp()
    expect(screen.queryByRole('status')).toBeNull()
  })

  const idsShownWith = (ids: string[]) => ids.filter((id) => screen.queryByTestId(`crm-opportunity-row-${id}`))

  it('Inspector の「活動」の節に、その商談の ToDo を出し、「活動を記録」で商談につけて作る', async () => {
    setupFollowUp()
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    render(<>{lastInspector()}</>)
    expect(screen.getByRole('region', { name: '活動' })).toHaveTextContent('見積もりを送る')
    fireEvent.click(screen.getByRole('button', { name: '活動を記録' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'ToDo' }))
    const input = screen.getByLabelText('ToDo の件名')
    fireEvent.change(input, { target: { value: '電話する' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(createTodo).toHaveBeenCalledWith({ subject: '電話する', owner_id: ME, what_opportunity_id: 'p1' })
    expect(createEvent).not.toHaveBeenCalled()
  })

  it('「活動を記録」→「行動」で、商談につけた行動を作る（開始は次の正時・終了は 1 時間後）', async () => {
    setupFollowUp()
    createEvent.mockResolvedValue(todo({ id: 'new-event', sobject: 'Event' }))
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '活動を記録' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '行動' }))
    const input = screen.getByLabelText('行動の件名')
    fireEvent.change(input, { target: { value: '訪問する' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(createTodo).not.toHaveBeenCalled()
    expect(createEvent).toHaveBeenCalledTimes(1)
    const arg = createEvent.mock.calls[0][0] as { subject: string; owner_id: string; what_opportunity_id: string; start_at: string; end_at: string }
    expect(arg).toMatchObject({ subject: '訪問する', owner_id: ME, what_opportunity_id: 'p1' })
    const start = new Date(arg.start_at)
    expect(start.getMinutes()).toBe(0)
    expect(new Date(arg.end_at).getTime() - start.getTime()).toBe(3_600_000)
    expect(start.getTime()).toBeGreaterThan(Date.now())
    expect(start.getTime() - Date.now()).toBeLessThanOrEqual(3_600_000)
  })

  it('活動の行を押すと Inspector が ToDo に替わり、「← 基幹刷新」で戻れる', () => {
    setupFollowUp()
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    const oppView = render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByTestId('crm-activity-row-t1'))
    oppView.unmount()
    const activityView = render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-activity-inspector')).toBeInTheDocument()
    expect(screen.getByLabelText('件名')).toHaveValue('見積もりを送る')
    fireEvent.click(screen.getByRole('button', { name: '← 基幹刷新' }))
    activityView.unmount()
    render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-opportunity-inspector')).toBeInTheDocument()
  })
})

describe('OpportunitiesClient — 上限を超えた space のサーバー検索', () => {
  beforeEach(() => {
    // 打鍵の待ち（setTimeout）も進められるようにする。今日は固定のまま
    vi.useFakeTimers({ now: new Date('2026-12-04T03:00:00Z'), shouldAdvanceTime: true })
  })

  const lastSearch = () => searchCalls[searchCalls.length - 1]
  const OLD = opp({ id: 'old1', name: '古い基幹の案件', stage_name: 'quote' })
  const type = (value: string) =>
    fireEvent.change(screen.getByRole('searchbox', { name: '商談を絞り込む' }), { target: { value } })

  it('上限内の space では、検索してもサーバーに問い合わせない（手元で絞る）', () => {
    setup({ truncated: false })
    type('基幹')
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(searchCalls.every((c) => !c.enabled)).toBe(true)
    expect(idsShown()).toEqual(['p1'])
    expect(screen.queryByTestId('crm-server-searching')).toBeNull()
  })

  it('上限を超えた space で 2 文字以上を打つと、待ってからサーバーに問い合わせ、結果を出す', () => {
    searchState.data = [OLD]
    setup({ truncated: true })
    type('基幹')
    expect(lastSearch().enabled).toBe(false)

    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(lastSearch()).toMatchObject({ kind: 'opportunities', query: '基幹', enabled: true })
    expect(screen.getByTestId('crm-opportunity-row-old1')).toBeInTheDocument()
    expect(screen.queryByTestId('crm-opportunity-row-p1')).toBeNull()
  })

  it('取引先名が当たった取引先の id も添えて問い合わせる', () => {
    searchState.data = []
    setup({ truncated: true })
    type('ベータ')
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(lastSearch().accountIds).toEqual(['a2'])
  })

  it('サーバーの結果にも、見方（未完了すべて など）を手元で重ねる', () => {
    searchState.data = [OLD, opp({ id: 'old2', name: '古い基幹の失注', stage_name: 'lost', is_closed: true, updated_at: '2026-11-25T00:00:00Z' })]
    setup({ truncated: true })
    type('基幹')
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByTestId('crm-opportunity-row-old1')).toBeInTheDocument()
    expect(screen.queryByTestId('crm-opportunity-row-old2')).toBeNull()
  })

  it('200 件を超えるときは検索語を足すよう伝える', () => {
    searchState.data = [OLD]
    searchState.hasMore = true
    setup({ truncated: true })
    type('基幹')
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByTestId('crm-server-search-has-more')).toHaveTextContent('検索語を足してください')
  })
})

describe('OpportunitiesClient — 責任者の節', () => {
  function con(over: Partial<CrmContact> & { id: string; name: string }): CrmContact {
    return {
      space_id: 's1', org_id: 'o1', sf_id: null, custom_fields: {}, created_by: ME, updated_by: null,
      created_at: '2026-11-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', account_id: 'a1',
      last_name: over.name, first_name: null, last_name_kana: null, first_name_kana: null, title: null, department: null,
      email: null, phone: null, mobile_phone: null, phone_digits: ' ', lead_source: null, description: '', owner_id: null,
      ...over,
    }
  }
  const CONTACTS = [
    con({ id: 'c1', name: '田中 太郎' }),
    con({ id: 'c2', name: '鈴木 花子' }),
    con({ id: 'c3', name: '別会社 一郎', account_id: 'a2' }),
  ]
  const ROLES: CrmOpportunityContactRole[] = [
    {
      id: 'r1', space_id: 's1', org_id: 'o1', sf_id: null, custom_fields: {}, created_by: ME, updated_by: null,
      created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
      opportunity_id: 'p1', contact_id: 'c1', role: 'Decision Maker', is_primary: true,
    },
  ]

  function open(opts: Parameters<typeof setup>[0] = {}) {
    setup({ contacts: CONTACTS, roles: ROLES, ...opts })
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    return render(<>{lastInspector()}</>)
  }

  it('商談を開くまでは責任者を読まず、開いた商談の id で読む', () => {
    setup({ contacts: CONTACTS, roles: ROLES })
    expect(mockRoles).toHaveBeenLastCalledWith(expect.objectContaining({ spaceId: 's1', orgId: 'o1', opportunityId: '', enabled: false }))
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    expect(mockRoles).toHaveBeenLastCalledWith(expect.objectContaining({ spaceId: 's1', orgId: 'o1', opportunityId: 'p1', enabled: true }))
  })

  it('Inspector に「責任者」の節を出し、付いている責任者を氏名・役割・主で見せる', () => {
    open()
    const region = screen.getByRole('region', { name: '責任者' })
    expect(within(region).getByRole('heading', { name: '責任者 (1)' })).toBeInTheDocument()
    expect(within(region).getByLabelText('田中 太郎の役割')).toHaveValue('Decision Maker')
    expect(within(region).getByRole('button', { name: '田中 太郎の主を外す' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('「＋」で商談の取引先の責任者を選ぶと addRole を呼ぶ。役割・主・外すもそれぞれのフックの関数を呼ぶ', () => {
    open()
    fireEvent.click(screen.getByRole('button', { name: '責任者を追加' }))
    const picker = screen.getByLabelText('追加する責任者')
    expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual(['選んでください', '鈴木 花子'])
    fireEvent.change(picker, { target: { value: 'c2' } })
    expect(roleOps.addRole).toHaveBeenCalledWith('c2')
    fireEvent.change(screen.getByLabelText('田中 太郎の役割'), { target: { value: 'Evaluator' } })
    expect(roleOps.setRole).toHaveBeenCalledWith('r1', 'Evaluator')
    fireEvent.click(screen.getByRole('button', { name: '田中 太郎の主を外す' }))
    expect(roleOps.setPrimary).toHaveBeenCalledWith('r1', false)
    fireEvent.click(screen.getByRole('button', { name: '田中 太郎を外す' }))
    expect(roleOps.removeRole).toHaveBeenCalledWith('r1')
  })

  it('保存に失敗したら、トーストで知らせる', async () => {
    roleOps.addRole.mockRejectedValue(new Error('追加できませんでした'))
    roleOps.removeRole.mockRejectedValue(new Error('外せませんでした'))
    open()
    fireEvent.click(screen.getByRole('button', { name: '責任者を追加' }))
    fireEvent.change(screen.getByLabelText('追加する責任者'), { target: { value: 'c2' } })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('追加できませんでした'))
    fireEvent.click(screen.getByRole('button', { name: '田中 太郎を外す' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('外せませんでした'))
  })

  it('名前を押すと、Inspector が責任者に替わり、「← 基幹刷新」で戻れる', () => {
    const view = open()
    fireEvent.click(screen.getByRole('button', { name: '田中 太郎' }))
    view.unmount()
    const contactView = render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-contact-inspector')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '← 基幹刷新' }))
    contactView.unmount()
    render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-opportunity-inspector')).toBeInTheDocument()
  })

  it('見るだけの人には、追加・役割の選択・外すを出さない', () => {
    open({ canWrite: false })
    const region = screen.getByRole('region', { name: '責任者' })
    expect(within(region).getByText('決裁者')).toBeInTheDocument()
    expect(within(region).queryByRole('button', { name: '責任者を追加' })).toBeNull()
    expect(within(region).queryByRole('combobox')).toBeNull()
    expect(within(region).queryByRole('button', { name: '田中 太郎を外す' })).toBeNull()
  })
})

// 一覧の「CSV で書き出す」: 保存は差し替えて、書き出した中身を見る
const mockDownload = vi.fn()
vi.mock('@/lib/crm/download', () => ({ downloadTextFile: (...a: unknown[]) => mockDownload(...a) }))

async function exportedCsv() {
  await waitFor(() => expect(mockDownload).toHaveBeenCalled())
  const [fileName, text] = mockDownload.mock.calls[0] as [string, string]
  const [headers, ...rows] = parseCsv(text)
  return { fileName, headers, rows, cell: (row: number, header: string) => rows[row][headers.indexOf(header)] }
}

describe('OpportunitiesClient — CSV で書き出す', () => {
  it('いま出ている行の全件を書き出す。取引先は uuid と名前の両方が入る', async () => {
    setup()
    const button = screen.getByRole('button', { name: 'CSV で書き出す' })
    const shown = idsShown().length
    expect(button).toHaveAttribute('title', expect.stringContaining(`${shown} 件`))
    fireEvent.click(button)
    const { fileName, headers, rows, cell } = await exportedCsv()
    expect(fileName).toMatch(/^crm-opportunity-\d{8}-\d{4}\.csv$/)
    expect(rows).toHaveLength(shown)
    const kikan = rows.findIndex((_, i) => cell(i, 'Name') === '基幹刷新')
    expect(cell(kikan, 'AccountId')).toBe('a1')
    expect(cell(kikan, 'Account.Name')).toBe('株式会社アルファ')
    expect(cell(kikan, 'Amount')).toBe('3000000')
    expect(cell(kikan, 'CloseDate')).toBe('2026-12-20')
    expect(headers.indexOf('AccountId')).toBeLessThan(headers.indexOf('Account.Name'))
  })

  it('0 件のときは押せない', () => {
    setup({ opps: [] })
    expect(screen.getByRole('button', { name: 'CSV で書き出す' })).toBeDisabled()
  })

  it('見るだけの人でも押せる', () => {
    setup({ canWrite: false })
    expect(screen.getByRole('button', { name: 'CSV で書き出す' })).toBeEnabled()
  })
})

describe('OpportunitiesClient — まとめて変更（選択モード）', () => {
  it('サーバー検索で見つけた行（手元の一覧に無い行）は選べない。手元にある行は選べる', () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      searchState.data = [opp({ id: 'old1', name: '古い基幹の案件', stage_name: 'quote' }), OPPS[0]]
      setup({ truncated: true })
      fireEvent.change(screen.getByRole('searchbox', { name: '商談を絞り込む' }), { target: { value: '基幹' } })
      act(() => {
        vi.advanceTimersByTime(600)
      })
      fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
      fireEvent.click(screen.getByTestId('crm-opportunity-row-old1'))
      fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
      const foundRow = screen.getByRole('checkbox', { name: '古い基幹の案件' })
      expect(foundRow).toHaveAttribute('aria-checked', 'false')
      expect(foundRow).toHaveAttribute('aria-disabled', 'true')
      expect(foundRow).toHaveAttribute('title', '検索で見つけた行はまとめて変えられません')
      expect(screen.getByRole('checkbox', { name: '基幹刷新' })).toHaveAttribute('aria-checked', 'true')
      expect(screen.getByText('1 件選択')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('編集できない人には「まとめて変更」ボタンが出ない', () => {
    setup({ canWrite: false })
    expect(screen.queryByRole('button', { name: 'まとめて変更' })).toBeNull()
  })

  it('ボタンを押して行を押すと、行が選ばれた状態になる。Inspector は開かない', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    expect(screen.getByRole('checkbox', { name: '基幹刷新' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('checkbox', { name: '保守契約' })).toHaveAttribute('aria-checked', 'false')
    expect(lastInspector()).toBeNull()
    // もう一度押すと外れる
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    expect(screen.getByRole('checkbox', { name: '基幹刷新' })).toHaveAttribute('aria-checked', 'false')
  })

  it('2 行選んで担当をまとめて変えると、updateOpportunity を 2 行それぞれに呼ぶ', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p2'))
    expect(screen.getByText('2 件選択')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: ME } })
    await waitFor(() => expect(updateOpportunity).toHaveBeenCalledTimes(2))
    expect(updateOpportunity).toHaveBeenCalledWith('p1', { owner_id: ME }, expect.objectContaining({ requireRow: true }))
    expect(updateOpportunity).toHaveBeenCalledWith('p2', { owner_id: ME }, expect.objectContaining({ requireRow: true }))
  })

  it('「選択をやめる」でバーが消え、行は元の押すと Inspector が開く形に戻る', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    expect(screen.getByRole('region', { name: 'まとめて変更' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '選択をやめる' }))
    expect(screen.queryByRole('region', { name: 'まとめて変更' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: '基幹刷新' })).toBeNull()
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    expect(lastInspector()).not.toBeNull()
  })

  it('フェーズをまとめて変えると、updateOpportunity を { stage_name } で 2 行に呼ぶ。無効なフェーズは候補に出ない', async () => {
    setup({
      stages: [...STAGES, stage({ api_name: 'old', label: '昔のフェーズ', sort_order: 5, is_active: false })],
    })
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p1'))
    fireEvent.click(screen.getByTestId('crm-opportunity-row-p2'))
    const select = screen.getByRole('combobox', { name: 'フェーズをまとめて変える' })
    const labels = within(select).getAllByRole('option').map((o) => o.textContent)
    expect(labels).toEqual(['フェーズを変える', '見積提出', '契約手続き', '受注', '失注'])
    fireEvent.change(select, { target: { value: 'procedure' } })
    await waitFor(() => expect(updateOpportunity).toHaveBeenCalledTimes(2))
    expect(updateOpportunity).toHaveBeenCalledWith('p1', { stage_name: 'procedure' }, expect.objectContaining({ requireRow: true }))
    expect(updateOpportunity).toHaveBeenCalledWith('p2', { stage_name: 'procedure' }, expect.objectContaining({ requireRow: true }))
  })
})
