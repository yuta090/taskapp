import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, waitFor, act } from '@testing-library/react'
import { LeadsClient } from '@/app/(internal)/[orgId]/project/[spaceId]/crm/leads/LeadsClient'
import type { CrmAccount, CrmLead, CrmLeadStatus } from '@/types/database'
import { parseCsv } from '@/lib/crm/csv'

/**
 * リードタブ（一覧 + Inspector）。
 * 列は 氏名 → 会社名 → 電話 → 状況 → 担当 → 作成日 → 注意。既定は未変換のリードだけ（「取引開始済みも」で足す）。
 * 作成は上の 1 行（姓 + 会社名 を打って Enter）。未着手 3 日は既定の状況のまま 3 日を超えたリード。
 */

const ME = 'u-me'

const mockPerms = vi.fn()
const mockMine = vi.fn()
const mockAccounts = vi.fn()
const mockLeads = vi.fn()
const mockLeadStatuses = vi.fn()
const mockSpaceAccess = vi.fn()
const mockMembers = vi.fn()
const setInspector = vi.fn()
const createLead = vi.fn()
const updateLead = vi.fn()
const deleteLead = vi.fn()
const convertLead = vi.fn()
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
vi.mock('@/lib/hooks/useCrmLeads', () => ({
  useCrmLeads: (...a: unknown[]) => mockLeads(...a),
  CRM_LEADS_MAX_ROWS: 5000,
}))
vi.mock('@/lib/hooks/useCrmCustomFieldDefs', () => ({
  useCrmCustomFieldDefs: () => ({ defs: [], defsOf: () => [], isPending: false, isLoadingError: false, error: null }),
  useCrmCustomFieldDefsLoader: () => async () => [],
}))
vi.mock('@/lib/hooks/useCrmCustomFieldValue', () => ({ useCrmCustomFieldValue: () => vi.fn() }))
vi.mock('@/lib/hooks/useCrmLeadStatuses', () => ({ useCrmLeadStatuses: (...a: unknown[]) => mockLeadStatuses(...a) }))
// 上限を超えた space のサーバー検索（通信はしない。呼ばれ方と、返す結果をテストが決める）
const searchCalls: Array<{ kind: string; query: string; enabled: boolean; includeConverted?: boolean }> = []
const searchState: { data: unknown[] | undefined; hasMore: boolean } = { data: undefined, hasMore: false }
vi.mock('@/lib/hooks/useCrmServerSearch', () => ({
  useCrmServerSearch: (
    kind: string,
    _spaceId: string,
    query: string,
    { enabled, includeConverted }: { enabled: boolean; includeConverted?: boolean }
  ) => {
    searchCalls.push({ kind, query, enabled, includeConverted })
    return {
      data: enabled ? searchState.data : undefined,
      hasMore: enabled ? searchState.hasMore : false,
      isPlaceholderData: false,
      isFetching: false,
      isError: false,
    }
  },
}))
vi.mock('@/lib/hooks/useCrmContacts', () => ({
  useCrmContacts: () => ({ contacts: [], isPending: false, isLoadingError: false, error: null, truncated: false, createContact: vi.fn(), updateContact: vi.fn(), deleteContact: vi.fn() }),
  CRM_CONTACTS_MAX_ROWS: 10000,
}))
vi.mock('@/lib/hooks/useCrmOpportunities', () => ({
  useCrmOpportunities: () => ({ opportunities: [], isPending: false, isLoadingError: false, error: null, truncated: false, createOpportunity: vi.fn(), updateOpportunity: vi.fn(), deleteOpportunity: vi.fn() }),
}))
const mockActivities = vi.fn()
vi.mock('@/lib/hooks/useCrmActivities', () => ({
  useCrmActivities: (...a: unknown[]) => (mockActivities(...a), { activities: [], openActivities: [], isPending: false, isLoadingError: false, error: null, truncated: false, createTodo: vi.fn(), updateActivity: vi.fn(), deleteActivity: vi.fn() }),
}))
vi.mock('@/lib/hooks/useCrmTaskStatuses', () => ({
  useCrmTaskStatuses: () => ({ statuses: [], defaultStatus: null, closedStatus: null, statusLabels: new Map(), isPending: false, isLoadingError: false, error: null }),
}))
// 商談の責任者（商談の Inspector だけが使う。この画面の対象ではないので空で足りる）
vi.mock('@/lib/hooks/useCrmOpportunityContactRoles', () => ({
  useCrmOpportunityContactRoles: () => ({
    roles: [],
    isPending: false,
    isLoadingError: false,
    error: null,
    addRole: vi.fn(),
    setRole: vi.fn(),
    setPrimary: vi.fn(),
    removeRole: vi.fn(),
  }),
}))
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
vi.mock('@/lib/hooks/useCrmOpportunityStages', () => ({
  useCrmOpportunityStages: () => ({ stages: [], activeStages: [], isPending: false, isLoadingError: false, error: null }),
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
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ key: index, index, start: index * 44, size: 44 })),
    measure: () => {},
  }),
}))

function status(api: string, sort: number, over: Partial<CrmLeadStatus> = {}): CrmLeadStatus {
  return {
    id: `ls-${api}`,
    space_id: 's1',
    org_id: 'o1',
    created_by: null,
    updated_by: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    api_name: api,
    label: api,
    sort_order: sort,
    is_default: false,
    is_converted: false,
    ...over,
  }
}
const STATUSES = [status('未対応', 1, { is_default: true }), status('対応中', 2), status('取引開始済み', 3, { is_converted: true })]

function lead(over: Partial<CrmLead> & { id: string; name: string }): CrmLead {
  return {
    space_id: 's1',
    org_id: 'o1',
    sf_id: null,
    custom_fields: {},
    created_by: ME,
    updated_by: null,
    created_at: '2026-12-04T00:00:00+09:00',
    updated_at: '2026-12-04T00:00:00+09:00',
    last_name: over.name,
    first_name: null,
    last_name_kana: null,
    first_name_kana: null,
    company: '株式会社C',
    company_kana: null,
    title: null,
    email: null,
    phone: null,
    mobile_phone: null,
    phone_digits: ' ',
    website: null,
    status: '未対応',
    lead_source: null,
    industry: null,
    rating: null,
    annual_revenue: null,
    number_of_employees: null,
    postal_code: null,
    state: null,
    city: null,
    street: null,
    country: null,
    description: '',
    owner_id: null,
    is_converted: false,
    converted_date: null,
    converted_account_id: null,
    converted_contact_id: null,
    converted_opportunity_id: null,
    ...over,
  }
}

const ACCOUNTS: CrmAccount[] = []
const L1 = lead({ id: 'l1', name: '鈴木 一郎', company: '株式会社アルファ', phone: '03-1111-2222', owner_id: 'u-yamada', created_at: '2026-11-20T00:00:00+09:00', updated_at: '2026-12-03T00:00:00+09:00' })
const L2 = lead({ id: 'l2', name: '佐藤 花子', company: 'ベータ商事', status: '対応中', owner_id: ME, created_at: '2026-11-10T00:00:00+09:00', updated_at: '2026-12-02T00:00:00+09:00' })
const L3 = lead({ id: 'l3', name: '高橋', company: 'ガンマ', created_at: '2026-12-04T00:00:00+09:00', updated_at: '2026-12-04T00:00:00+09:00' })
const CONVERTED = lead({ id: 'l9', name: '渡辺 九', company: 'イプシロン', status: '取引開始済み', is_converted: true, converted_date: '2026-12-01', converted_account_id: 'a1', converted_contact_id: 'c1', created_at: '2026-11-01T00:00:00+09:00', updated_at: '2026-12-01T00:00:00+09:00' })
const OPEN = [L1, L2, L3]

function setup(opts: { canWrite?: boolean; leads?: CrmLead[]; converted?: CrmLead[]; pending?: boolean; canManage?: boolean; truncated?: boolean } = {}) {
  const { canWrite = true, leads = OPEN, converted = [CONVERTED], pending = false, canManage = false, truncated = false } = opts
  mockPerms.mockReturnValue({ enabledForOrg: true, canManage, meId: ME })
  mockMine.mockReturnValue({ rows: [{ space_id: 's1', can_write: canWrite }], isPending: false, isLoadingError: false })
  mockAccounts.mockReturnValue({ accounts: ACCOUNTS, isPending: false, isLoadingError: false, error: null, truncated: false, createAccount: vi.fn(), updateAccount: vi.fn(), archiveAccount: vi.fn(), deleteAccount: vi.fn() })
  // 取引開始済みは、includeConverted のときだけ読む（本物のフックと同じ）
  mockLeads.mockImplementation((o: { includeConverted?: boolean }) => ({
    leads,
    convertedLeads: o.includeConverted ? converted : [],
    isPending: pending,
    isLoadingError: false,
    error: null,
    truncated,
    createLead,
    updateLead,
    deleteLead,
    convertLead,
  }))
  mockLeadStatuses.mockReturnValue({
    statuses: STATUSES,
    defaultStatus: STATUSES[0],
    convertedStatus: STATUSES[2],
    statusLabels: new Map(STATUSES.map((s) => [s.api_name, s.label])),
    isPending: false,
    isLoadingError: false,
    error: null,
  })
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
  return render(<LeadsClient orgId="o1" spaceId="s1" />)
}

function lastInspector(): React.ReactNode {
  const calls = setInspector.mock.calls
  return calls[calls.length - 1]?.[0] ?? null
}

const rowIds = (all: CrmLead[]) => all.filter((l) => screen.queryByTestId(`crm-lead-row-${l.id}`)).map((l) => l.id)

beforeEach(() => {
  vi.clearAllMocks()
  // 並べ方はブラウザの URL を正本に読むので、前のテストで書いた ?sort= を消す
  window.history.replaceState(null, '', '/')
  searchCalls.length = 0
  searchState.data = undefined
  searchState.hasMore = false
  // 「未着手 3 日」は今日の日付で決まるので、日付だけ固定する（タイマーは本物のまま）
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-05T12:00:00+09:00'))
  searchParamsRef.current = new URLSearchParams()
  createLead.mockImplementation(async () => L3)
  updateLead.mockResolvedValue(undefined)
  deleteLead.mockResolvedValue(undefined)
  convertLead.mockResolvedValue({ account_id: 'a1', contact_id: 'c1', opportunity_id: null, account_created: true })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('LeadsClient — 一覧', () => {
  it('見出しは 氏名 → 会社名 → 電話 → 状況 → 担当 → 作成日 → 注意', () => {
    setup()
    const headers = within(screen.getByTestId('crm-leads-header')).getAllByText(/./).map((el) => el.textContent)
    expect(headers).toEqual(['氏名', '会社名', '電話', '状況', '担当', '作成日', '注意'])
  })

  it('行に 氏名・会社名・電話・状況・担当・作成日（日本時間）を出す', () => {
    setup()
    const cells = within(screen.getByTestId('crm-lead-row-l1')).getAllByText(/./).map((el) => el.textContent)
    expect(cells.slice(0, 6)).toEqual(['鈴木 一郎', '株式会社アルファ', '03-1111-2222', '未対応', '山田', '11/20'])
  })

  it('既定は未変換のリードだけ。件数を出す', () => {
    setup()
    expect(rowIds([...OPEN, CONVERTED])).toEqual(['l1', 'l2', 'l3'])
    expect(screen.getByText('3 件')).toBeInTheDocument()
  })

  it('「取引開始済みも」を付けると、取引開始済みも並ぶ（URL に残る）。外すと消える', () => {
    setup()
    fireEvent.click(screen.getByRole('checkbox', { name: '取引開始済みも' }))
    expect(rowIds([...OPEN, CONVERTED])).toEqual(['l1', 'l2', 'l3', 'l9'])
    expect(mockLeads).toHaveBeenLastCalledWith(expect.objectContaining({ includeConverted: true }))
    expect(window.location.search).toContain('converted=1')
    fireEvent.click(screen.getByRole('checkbox', { name: '取引開始済みも' }))
    expect(rowIds([...OPEN, CONVERTED])).toEqual(['l1', 'l2', 'l3'])
    expect(window.location.search).not.toContain('converted')
  })

  it('状況の絞り込み: 未対応（既定の状況）・対応中・すべて', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '未対応' }))
    expect(rowIds(OPEN)).toEqual(['l1', 'l3'])
    fireEvent.click(screen.getByRole('button', { name: '対応中' }))
    expect(rowIds(OPEN)).toEqual(['l2'])
    fireEvent.click(screen.getByRole('button', { name: 'すべて' }))
    expect(rowIds(OPEN)).toEqual(['l1', 'l2', 'l3'])
  })

  it('状況の絞り込みも見方に入る（選ぶとその見方の名前がボタンに出る・当てると戻る）', () => {
    mockSavedViews.views = [{ id: 'v1', name: '未対応だけ', sobject: 'Lead', filters: { status: 'new' } }]
    setup()
    expect(screen.queryByRole('button', { name: /未対応だけ/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '未対応' }))
    expect(screen.getByRole('button', { name: /未対応だけ（見方）/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'すべて' }))
    fireEvent.click(screen.getByRole('button', { name: /見方/ }))
    fireEvent.click(screen.getByRole('button', { name: '未対応だけ' }))
    expect(screen.getByRole('button', { name: '未対応' })).toHaveAttribute('aria-pressed', 'true')
    mockSavedViews.views = []
  })

  it('担当の絞り込み: 自分・全員・担当者', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '自分' }))
    expect(rowIds(OPEN)).toEqual(['l2'])
    fireEvent.click(screen.getByRole('button', { name: '全員' }))
    expect(rowIds(OPEN)).toEqual(['l1', 'l2', 'l3'])
    fireEvent.change(screen.getByRole('combobox', { name: '担当者を選ぶ' }), { target: { value: 'u-yamada' } })
    expect(rowIds(OPEN)).toEqual(['l1'])
  })

  it('初めて読み込む間だけ骨組みを出す', () => {
    const { unmount } = setup({ pending: true, leads: [] })
    expect(screen.getByTestId('crm-leads-skeleton')).toBeInTheDocument()
    unmount()
    setup()
    expect(screen.queryByTestId('crm-leads-skeleton')).toBeNull()
  })

  it('1 件も無いときは作り方を案内し、絞り込みで 0 件になったらそう伝える', () => {
    const { unmount } = setup({ leads: [] })
    expect(screen.getByText(/リードがまだありません/)).toBeInTheDocument()
    unmount()
    setup()
    fireEvent.click(screen.getByRole('button', { name: '自分' }))
    fireEvent.click(screen.getByRole('button', { name: '未対応' }))
    expect(screen.getByText('条件に合うリードはありません')).toBeInTheDocument()
  })
})

// 画面に出ている行の並び（DOM の順）
const domRowIds = () =>
  screen.queryAllByTestId(/^crm-lead-row-/).map((el) => (el.getAttribute('data-testid') ?? '').replace('crm-lead-row-', ''))

describe('LeadsClient — 見出しで並べ替え', () => {
  it('並べ替えなしのときは、読み込んだ順のまま', () => {
    setup()
    expect(domRowIds()).toEqual(['l1', 'l2', 'l3'])
  })

  it('状況の見出しを押すと選択肢の並び順（未対応 → 対応中）で並び、もう一度押すと逆になる。URL にも残る', () => {
    setup({ leads: [L2, L1, L3] })
    fireEvent.click(screen.getByTestId('crm-sort-status'))
    expect(domRowIds()).toEqual(['l1', 'l3', 'l2'])
    expect(window.location.search).toContain('sort=status')
    fireEvent.click(screen.getByTestId('crm-sort-status'))
    expect(domRowIds()).toEqual(['l2', 'l1', 'l3'])
    expect(window.location.search).toContain('sort=-status')
  })

  it('作成日の見出しは新しい順が先（既定は降順）。もう一度押すと古い順', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-sort-created'))
    expect(domRowIds()).toEqual(['l3', 'l1', 'l2'])
    fireEvent.click(screen.getByTestId('crm-sort-created'))
    expect(domRowIds()).toEqual(['l2', 'l1', 'l3'])
  })

  it('担当は担当者名で並べ、担当なしは末尾', () => {
    // 山田(l1)・田中(l2)・なし(l3)。漢字の並びは照合順に任せ、向きを逆にしても「なし」が末尾のままなことを確かめる
    setup({ leads: [L3, L2, L1] })
    fireEvent.click(screen.getByTestId('crm-sort-owner'))
    const asc = domRowIds()
    expect(asc[2]).toBe('l3')
    fireEvent.click(screen.getByTestId('crm-sort-owner'))
    const desc = domRowIds()
    expect(desc[2]).toBe('l3')
    expect(desc.slice(0, 2)).toEqual([...asc.slice(0, 2)].reverse())
  })

  it('?sort= の URL から開くと、その順で出る', () => {
    window.history.replaceState(null, '', '/?sort=-created')
    setup()
    expect(domRowIds()).toEqual(['l3', 'l1', 'l2'])
    expect(screen.getByTestId('crm-sort-created').getAttribute('aria-label')).toContain('降順で並べています')
    // 表の親が無い role="row" は読み上げを誤らせるので付けない
    expect(document.querySelector('[role="row"], [role="columnheader"]')).toBeNull()
  })

  it('知らない列名の ?sort= は無視して、読み込んだ順', () => {
    window.history.replaceState(null, '', '/?sort=bogus')
    setup()
    expect(domRowIds()).toEqual(['l1', 'l2', 'l3'])
  })
})

describe('LeadsClient — 未着手3日', () => {
  it('既定の状況のまま 3 日を超えたリードにだけ「未着手3日」を出す', () => {
    setup()
    // l1: 11/20 作成・未対応のまま → 出る / l2: 古いが対応中 → 出ない / l3: 12/04 作成 → 出ない
    expect(within(screen.getByTestId('crm-lead-row-l1')).getByText('未着手3日')).toBeInTheDocument()
    expect(within(screen.getByTestId('crm-lead-row-l2')).queryByText('未着手3日')).toBeNull()
    expect(within(screen.getByTestId('crm-lead-row-l3')).queryByText('未着手3日')).toBeNull()
  })

  it('取引開始済みのリードには出さない', () => {
    setup()
    fireEvent.click(screen.getByRole('checkbox', { name: '取引開始済みも' }))
    expect(within(screen.getByTestId('crm-lead-row-l9')).queryByText('未着手3日')).toBeNull()
  })
})

describe('LeadsClient — 作成（上の 1 行）', () => {
  function fill(lastName: string, company: string) {
    const last = screen.getByRole('textbox', { name: '姓を入力' })
    const comp = screen.getByRole('textbox', { name: '会社名を入力' })
    fireEvent.change(last, { target: { value: lastName } })
    fireEvent.change(comp, { target: { value: company } })
    return { last, comp }
  }

  it('姓と会社名を打って Enter で作る。担当は自分。入力欄は空に戻り、Inspector が開く', async () => {
    setup()
    const { last, comp } = fill('  山本  ', ' 株式会社D ')
    await act(async () => {
      fireEvent.keyDown(comp, { key: 'Enter' })
    })
    expect(createLead).toHaveBeenCalledWith({ last_name: '山本', company: '株式会社D', owner_id: ME })
    expect(last).toHaveValue('')
    expect(comp).toHaveValue('')
    await waitFor(() => expect(lastInspector()).not.toBeNull())
  })

  it('姓の欄の Enter でも作れる', async () => {
    setup()
    const { last } = fill('山本', '株式会社D')
    await act(async () => {
      fireEvent.keyDown(last, { key: 'Enter' })
    })
    expect(createLead).toHaveBeenCalledTimes(1)
  })

  it('どちらかが空なら作らず、足りない欄へ進める', () => {
    setup()
    const { last, comp } = fill('山本', '')
    fireEvent.keyDown(last, { key: 'Enter' })
    expect(createLead).not.toHaveBeenCalled()
    expect(comp).toHaveFocus()
    fireEvent.change(last, { target: { value: '' } })
    fireEvent.change(comp, { target: { value: '株式会社D' } })
    fireEvent.keyDown(comp, { key: 'Enter' })
    expect(createLead).not.toHaveBeenCalled()
    expect(last).toHaveFocus()
  })

  it('日本語の変換を確定する Enter では作らない', () => {
    setup()
    const { last } = fill('やまもと', '株式会社D')
    fireEvent.keyDown(last, { key: 'Enter', isComposing: true })
    expect(createLead).not.toHaveBeenCalled()
  })

  it('作成に失敗したら、入力した姓と会社名を戻す', async () => {
    createLead.mockRejectedValueOnce(new Error('boom'))
    setup()
    const { last, comp } = fill('失敗', '株式会社X')
    await act(async () => {
      fireEvent.keyDown(comp, { key: 'Enter' })
    })
    await waitFor(() => expect(last).toHaveValue('失敗'))
    expect(comp).toHaveValue('株式会社X')
  })
})

describe('LeadsClient — 見るだけの人', () => {
  it('作成欄を出さない。案内も出さない', () => {
    const { unmount } = setup({ canWrite: false })
    expect(screen.queryByRole('textbox', { name: '姓を入力' })).toBeNull()
    expect(screen.getByTestId('crm-lead-row-l1')).toBeInTheDocument()
    unmount()
    setup({ canWrite: false, leads: [] })
    expect(screen.queryByText(/上の欄に姓と会社名/)).toBeNull()
  })

  it('行を押すと Inspector に出るが、入力欄・取引の開始は無い', () => {
    setup({ canWrite: false })
    fireEvent.click(screen.getByTestId('crm-lead-row-l1'))
    render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-lead-inspector')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: '取引を開始' })).toBeNull()
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
  })
})

describe('LeadsClient — Inspector', () => {
  it('行を押すと、右の Inspector にそのリードが出る', () => {
    setup()
    expect(lastInspector()).toBeNull()
    fireEvent.click(screen.getByTestId('crm-lead-row-l2'))
    render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('姓')).toHaveValue('佐藤 花子')
  })

  it('Inspector で直すと updateLead を呼ぶ', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-lead-row-l2'))
    render(<>{lastInspector()}</>)
    const title = screen.getByLabelText('役職')
    fireEvent.change(title, { target: { value: '課長' } })
    fireEvent.blur(title)
    expect(updateLead).toHaveBeenCalledWith('l2', { title: '課長' })
  })

  it('取引を開始すると convertLead を呼ぶ', async () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-lead-row-l1'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '取引を開始' }))
    await act(async () => {
      fireEvent.click(within(screen.getByRole('region', { name: '取引の開始' })).getByRole('button', { name: '取引を開始' }))
    })
    expect(convertLead).toHaveBeenCalledWith(
      'l1',
      expect.objectContaining({ accountId: null, accountName: '株式会社アルファ', createOpportunity: true, ownerId: 'u-yamada' })
    )
  })

  it('取引の開始に失敗したら、原因ごとの文言で知らせ、パネルは閉じない', async () => {
    const { toast } = await import('sonner')
    convertLead.mockRejectedValueOnce(Object.assign(new Error('x'), { code: '42501' }))
    setup()
    fireEvent.click(screen.getByTestId('crm-lead-row-l1'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '取引を開始' }))
    await act(async () => {
      fireEvent.click(within(screen.getByRole('region', { name: '取引の開始' })).getByRole('button', { name: '取引を開始' }))
    })
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('権限'))
    expect(screen.getByRole('region', { name: '取引の開始' })).toBeInTheDocument()
  })

  it('消せるのは管理者だけ。消したら Inspector を閉じる', async () => {
    const first = setup({ canManage: false })
    fireEvent.click(screen.getByTestId('crm-lead-row-l2'))
    const view = render(<>{lastInspector()}</>)
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
    view.unmount()
    first.unmount()

    setup({ canManage: true })
    fireEvent.click(screen.getByTestId('crm-lead-row-l2'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '削除する' }))
    })
    expect(deleteLead).toHaveBeenCalledWith('l2')
    await waitFor(() => expect(lastInspector()).toBeNull())
  })

  it('閉じるを押すと Inspector を閉じる。画面を離れると空にする', () => {
    const { unmount } = setup()
    fireEvent.click(screen.getByTestId('crm-lead-row-l2'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }))
    expect(lastInspector()).toBeNull()
    unmount()
    expect(lastInspector()).toBeNull()
  })

  it('URL の ?lead= で開いた行を Inspector に出す', () => {
    searchParamsRef.current = new URLSearchParams('lead=l1')
    setup()
    render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('姓')).toHaveValue('鈴木 一郎')
  })

  it('リードのパネルは活動を使わないので、活動（最大 10,000 件）を読まない', () => {
    searchParamsRef.current = new URLSearchParams('lead=l1')
    setup()
    render(<>{lastInspector()}</>)
    expect(mockActivities).toHaveBeenCalled()
    for (const call of mockActivities.mock.calls) {
      expect(call[0]).toMatchObject({ enabled: false })
    }
  })

  it('取引開始済みのリードを開くと、読むだけで、取引先を開ける', () => {
    searchParamsRef.current = new URLSearchParams('lead=l9&converted=1')
    setup()
    render(<>{lastInspector()}</>)
    expect(screen.queryByLabelText('役職')).toBeNull()
    expect(screen.getByRole('button', { name: '取引先を開く' })).toBeInTheDocument()
  })
})

describe('LeadsClient — 上限を超えた space のサーバー検索', () => {
  beforeEach(() => {
    // 打鍵の待ち（setTimeout）も進められるようにする。今日は固定のまま
    vi.useFakeTimers({ now: new Date('2026-12-05T12:00:00+09:00'), shouldAdvanceTime: true })
  })

  const lastSearch = () => searchCalls[searchCalls.length - 1]
  const OLD = lead({ id: 'old1', name: '古田 一', company: '古い会社', updated_at: '2026-01-01T00:00:00+09:00' })
  const box = () => screen.getByRole('searchbox', { name: 'リードを絞り込む' })
  const type = (value: string) => fireEvent.change(box(), { target: { value } })

  it('上限内の space には、検索欄を出さない（今までの見た目のまま）', () => {
    setup({ truncated: false })
    expect(screen.queryByRole('searchbox', { name: 'リードを絞り込む' })).toBeNull()
    expect(searchCalls.every((c) => !c.enabled)).toBe(true)
  })

  it('上限を超えた space には検索欄が出て、1 文字のうちは問い合わせない', () => {
    setup({ truncated: true })
    type('古')
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(searchCalls.every((c) => !c.enabled)).toBe(true)
  })

  it('2 文字以上を打つと、待ってからサーバーに問い合わせ、結果を出す', () => {
    searchState.data = [OLD]
    setup({ truncated: true })
    type('古田')
    expect(lastSearch().enabled).toBe(false)

    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(lastSearch()).toMatchObject({ kind: 'leads', query: '古田', enabled: true, includeConverted: false })
    expect(screen.getByTestId('crm-lead-row-old1')).toBeInTheDocument()
    expect(screen.queryByTestId('crm-lead-row-l1')).toBeNull()
  })

  it('サーバーの結果にも、担当の絞り込みを手元で重ねる', () => {
    searchState.data = [{ ...OLD, owner_id: ME }, lead({ id: 'old2', name: '古田 二', owner_id: 'u-yamada' })]
    setup({ truncated: true })
    type('古田')
    fireEvent.click(screen.getByRole('button', { name: '自分' }))
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByTestId('crm-lead-row-old1')).toBeInTheDocument()
    expect(screen.queryByTestId('crm-lead-row-old2')).toBeNull()
  })

  it('「取引開始済みも」を付けたときは、取引開始済みも探す', () => {
    searchState.data = []
    setup({ truncated: true })
    fireEvent.click(screen.getByRole('checkbox', { name: '取引開始済みも' }))
    type('古田')
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(lastSearch()).toMatchObject({ enabled: true, includeConverted: true })
  })

  it('200 件を超えるときは検索語を足すよう伝える', () => {
    searchState.data = [OLD]
    searchState.hasMore = true
    setup({ truncated: true })
    type('古田')
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByTestId('crm-server-search-has-more')).toHaveTextContent('検索語を足してください')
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

describe('LeadsClient — CSV で書き出す', () => {
  it('いま出ている行の全件を書き出す', async () => {
    setup()
    const button = screen.getByRole('button', { name: 'CSV で書き出す' })
    expect(button).toHaveAttribute('title', expect.stringContaining('3 件'))
    fireEvent.click(button)
    const { fileName, rows, cell } = await exportedCsv()
    expect(fileName).toMatch(/^crm-lead-\d{8}-\d{4}\.csv$/)
    expect(rows).toHaveLength(3)
    const suzuki = rows.findIndex((_, i) => cell(i, 'Id') === 'l1')
    expect(cell(suzuki, 'Company')).toBe('株式会社アルファ')
  })

  it('「取引開始済みも」を付けても、取引開始済みの行は書き出さない（注記を出す）', async () => {
    setup()
    expect(screen.queryByText('取引開始済みのリードは書き出しません')).toBeNull()
    fireEvent.click(screen.getByLabelText(/取引開始済みも/))
    expect(screen.getByText('取引開始済みのリードは書き出しません')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'CSV で書き出す' }))
    const { rows, cell } = await exportedCsv()
    expect(rows).toHaveLength(3)
    expect(rows.map((_, i) => cell(i, 'Id'))).not.toContain('l9')
  })

  it('0 件のときは押せない', () => {
    setup({ leads: [], converted: [] })
    expect(screen.getByRole('button', { name: 'CSV で書き出す' })).toBeDisabled()
  })

  it('見るだけの人でも押せる', () => {
    setup({ canWrite: false })
    expect(screen.getByRole('button', { name: 'CSV で書き出す' })).toBeEnabled()
  })
})

describe('LeadsClient — まとめて変更（選択モード）', () => {
  it('サーバー検索で見つけた行（手元の一覧に無い行）は選べない。手元にある行は選べる', () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      searchState.data = [lead({ id: 'old1', name: '鈴木 旧', company: '古い会社' }), L1]
      setup({ truncated: true })
      fireEvent.change(screen.getByRole('searchbox', { name: 'リードを絞り込む' }), { target: { value: '鈴木' } })
      act(() => {
        vi.advanceTimersByTime(600)
      })
      fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
      fireEvent.click(screen.getByTestId('crm-lead-row-old1'))
      fireEvent.click(screen.getByTestId('crm-lead-row-l1'))
      const foundRow = screen.getByRole('checkbox', { name: '鈴木 旧' })
      expect(foundRow).toHaveAttribute('aria-checked', 'false')
      expect(foundRow).toHaveAttribute('aria-disabled', 'true')
      expect(foundRow).toHaveAttribute('title', '検索で見つけた行はまとめて変えられません')
      expect(screen.getByRole('checkbox', { name: '鈴木 一郎' })).toHaveAttribute('aria-checked', 'true')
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
    fireEvent.click(screen.getByTestId('crm-lead-row-l1'))
    expect(screen.getByRole('checkbox', { name: '鈴木 一郎' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('checkbox', { name: '佐藤 花子' })).toHaveAttribute('aria-checked', 'false')
    expect(lastInspector()).toBeNull()
    // もう一度押すと外れる
    fireEvent.click(screen.getByTestId('crm-lead-row-l1'))
    expect(screen.getByRole('checkbox', { name: '鈴木 一郎' })).toHaveAttribute('aria-checked', 'false')
  })

  it('2 行選んで担当をまとめて変えると、updateLead を 2 行それぞれに呼ぶ', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    fireEvent.click(screen.getByTestId('crm-lead-row-l1'))
    fireEvent.click(screen.getByTestId('crm-lead-row-l2'))
    expect(screen.getByText('2 件選択')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: ME } })
    await waitFor(() => expect(updateLead).toHaveBeenCalledTimes(2))
    expect(updateLead).toHaveBeenCalledWith('l1', { owner_id: ME }, expect.objectContaining({ requireRow: true }))
    expect(updateLead).toHaveBeenCalledWith('l2', { owner_id: ME }, expect.objectContaining({ requireRow: true }))
  })

  it('「選択をやめる」でバーが消え、行は元の押すと Inspector が開く形に戻る', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    expect(screen.getByRole('region', { name: 'まとめて変更' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '選択をやめる' }))
    expect(screen.queryByRole('region', { name: 'まとめて変更' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: '鈴木 一郎' })).toBeNull()
    fireEvent.click(screen.getByTestId('crm-lead-row-l1'))
    expect(lastInspector()).not.toBeNull()
  })

  it('「取引開始済みも」を付けた見方では「選択」を出さず、付けたら選択を終える', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    fireEvent.click(screen.getByTestId('crm-lead-row-l1'))
    fireEvent.click(screen.getByRole('checkbox', { name: '取引開始済みも' }))
    expect(screen.queryByRole('region', { name: 'まとめて変更' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'まとめて変更' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: '鈴木 一郎' })).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: '取引開始済みも' }))
    expect(screen.getByRole('button', { name: 'まとめて変更' })).toBeInTheDocument()
  })
})
