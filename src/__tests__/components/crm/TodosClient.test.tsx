import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import { TodosClient } from '@/app/(internal)/[orgId]/project/[spaceId]/crm/todos/TodosClient'
import { event, todo } from './activityFixtures'
import type { CrmAccount, CrmActivity, CrmContact, CrmOpportunity, CrmTaskStatus } from '@/types/database'
import { parseCsv } from '@/lib/crm/csv'
import { NEXT_TODO_SUBJECT } from '@/lib/crm/nextTodo'
import { toast } from 'sonner'

/**
 * ToDo タブ（期日で 期限切れ / 今日 / 今後 / 期日なし に分けた一覧 + Inspector）。
 * 列は 件名 → 期日 → 状況 → 関連 → 名前 → 担当（Portal と同じ並び）。左の四角を押すと、その場で完了にする。
 * 既定は「自分」の未完了。見るだけの人には作成欄も完了の四角も出さない。
 */

const ME = 'u-me'

const mockPerms = vi.fn()
const mockMine = vi.fn()
const mockActivities = vi.fn()
const mockStatuses = vi.fn()
const mockAccounts = vi.fn()
const mockContacts = vi.fn()
const mockOpps = vi.fn()
const mockStages = vi.fn()
const mockSpaceAccess = vi.fn()
const mockMembers = vi.fn()
const setInspector = vi.fn()
const createTodo = vi.fn()
const updateActivity = vi.fn()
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
vi.mock('@/lib/hooks/useCrmActivities', () => ({
  useCrmActivities: (...a: unknown[]) => mockActivities(...a),
  CRM_ACTIVITIES_MAX_ROWS: 10000,
  CRM_OPEN_ACTIVITIES_MAX_ROWS: 10000,
}))
vi.mock('@/lib/hooks/useCrmTaskStatuses', () => ({ useCrmTaskStatuses: (...a: unknown[]) => mockStatuses(...a) }))
vi.mock('@/lib/hooks/useCrmAccounts', () => ({
  useCrmAccounts: (...a: unknown[]) => mockAccounts(...a),
  // 一覧の外の取引先を 1 件だけ読むフック（この画面のテストでは使わない）
  useCrmAccountById: () => ({ account: null, isPending: false }),
}))
vi.mock('@/lib/hooks/useCrmContacts', () => ({ useCrmContacts: (...a: unknown[]) => mockContacts(...a) }))
vi.mock('@/lib/hooks/useCrmOpportunities', () => ({ useCrmOpportunities: (...a: unknown[]) => mockOpps(...a) }))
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
vi.mock('@/lib/hooks/useCrmOpportunityStages', () => ({ useCrmOpportunityStages: (...a: unknown[]) => mockStages(...a) }))
// リード（Inspector がリードのパネルを出すときだけ使う。この画面の対象ではないので空で足りる）
// 手元のキャッシュにあるリード（書き出しの Who.Email に使う）
let cachedLeads: Array<{ id: string; email: string | null }> = []
vi.mock('@/lib/hooks/useCrmLeads', () => ({
  useCrmLeads: () => ({
    leads: cachedLeads,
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
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))
// jsdom には高さが無く、仮想化すると 1 行も描かれない。ここでは全行を描く
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 44,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ key: index, index, start: index * 44, size: 44 })),
    measure: () => {},
  }),
}))

const STATUSES = [
  { id: 'st1', space_id: 's1', org_id: 'o1', api_name: 'not_started', label: '未着手', sort_order: 1, is_default: true, is_closed: false },
  { id: 'st2', space_id: 's1', org_id: 'o1', api_name: 'in_progress', label: '進行中', sort_order: 2, is_default: false, is_closed: false },
  { id: 'st3', space_id: 's1', org_id: 'o1', api_name: 'completed', label: '完了', sort_order: 3, is_default: false, is_closed: true },
] as unknown as CrmTaskStatus[]

const ACCOUNTS = [{ id: 'a1', name: '株式会社アルファ', archived_at: null }] as unknown as CrmAccount[]
const CONTACTS = [{ id: 'c1', name: '佐藤 花子', account_id: 'a1' }] as unknown as CrmContact[]
const OPPS = [{ id: 'p1', name: '基幹刷新', account_id: 'a1', stage_name: 'quote', is_closed: false }] as unknown as CrmOpportunity[]

// 今日は日本の 2026-12-04
const ACTIVITIES: CrmActivity[] = [
  todo({ id: 'over', subject: '期限切れの件', activity_date: '2026-12-01', owner_id: ME, what_opportunity_id: 'p1', account_id: null, who_contact_id: 'c1' }),
  todo({ id: 'today', subject: '今日の件', activity_date: '2026-12-04', owner_id: ME, what_opportunity_id: null, what_account_id: 'a1', account_id: 'a1', who_contact_id: null }),
  todo({ id: 'later', subject: '来週の件', activity_date: '2026-12-10', owner_id: ME, status: 'in_progress', account_id: null }),
  todo({ id: 'none', subject: '期日なしの件', activity_date: null, owner_id: ME, account_id: null }),
  todo({ id: 'other', subject: '山田さんの件', activity_date: '2026-12-02', owner_id: 'u-yamada', account_id: null }),
  todo({ id: 'done', subject: '終わった件', activity_date: '2026-11-30', owner_id: ME, is_closed: true, status: 'completed', completed_at: '2026-12-02T01:00:00Z', account_id: null }),
  todo({ id: 'old-done', subject: '昔に終わった件', owner_id: ME, is_closed: true, status: 'completed', completed_at: '2026-09-01T01:00:00Z', account_id: null }),
]

function setup(
  opts: {
    canWrite?: boolean
    activities?: CrmActivity[]
    pending?: boolean
    /** 未完了の ToDo だけの一覧（既定は activities の未完了の Task。全件とは別に読む） */
    openActivities?: CrmActivity[]
    openPending?: boolean
    openLoadingError?: boolean
    openTruncated?: boolean
    truncated?: boolean
  } = {}
) {
  const { canWrite = true, activities = ACTIVITIES, pending = false, truncated = false } = opts
  const {
    openActivities = activities.filter((a) => a.sobject === 'Task' && !a.is_closed),
    openPending = pending,
    openLoadingError = false,
    openTruncated = false,
  } = opts
  mockPerms.mockReturnValue({ enabledForOrg: true, canManage: false, meId: ME })
  mockMine.mockReturnValue({ rows: [{ space_id: 's1', can_write: canWrite }], isPending: false, isLoadingError: false })
  mockActivities.mockReturnValue({
    activities,
    isPending: pending,
    isLoadingError: false,
    error: null,
    truncated,
    openActivities,
    openPending,
    openLoadingError,
    openTruncated,
    createTodo,
    updateActivity,
    deleteActivity: vi.fn(),
  })
  mockStatuses.mockReturnValue({
    statuses: STATUSES,
    defaultStatus: STATUSES[0],
    closedStatus: STATUSES[2],
    statusLabels: new Map(STATUSES.map((s) => [s.api_name, s.label])),
    isPending: false,
    isLoadingError: false,
    error: null,
  })
  mockAccounts.mockReturnValue({ accounts: ACCOUNTS, isPending: false, isLoadingError: false, error: null, truncated: false, updateAccount: vi.fn(), archiveAccount: vi.fn(), deleteAccount: vi.fn() })
  mockContacts.mockReturnValue({ contacts: CONTACTS, isPending: false, isLoadingError: false, error: null, truncated: false, createContact: vi.fn(), updateContact: vi.fn(), deleteContact: vi.fn() })
  mockOpps.mockReturnValue({ opportunities: OPPS, isPending: false, isLoadingError: false, error: null, truncated: false, createOpportunity: vi.fn(), updateOpportunity: vi.fn(), deleteOpportunity: vi.fn() })
  mockStages.mockReturnValue({ stages: [], activeStages: [], isPending: false, isLoadingError: false, error: null })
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
  return render(<TodosClient orgId="o1" spaceId="s1" />)
}

const rowIds = () =>
  ACTIVITIES.map((a) => a.id).filter((id) => screen.queryByTestId(`crm-todo-row-${id}`))
const headings = () => screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)

beforeEach(() => {
  vi.clearAllMocks()
  cachedLeads = []
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-04T03:00:00Z') })
  searchParamsRef.current = new URLSearchParams()
  updateActivity.mockResolvedValue(undefined)
  createTodo.mockImplementation(async (input: { subject: string }) => todo({ id: 'new-todo', subject: input.subject }))
})
afterEach(() => vi.useRealTimers())

describe('TodosClient — 一覧', () => {
  it('見出しは 件名 → 期日 → 状況 → 関連 → 名前 → 担当（Portal と同じ並び）', () => {
    setup()
    const headers = within(screen.getByTestId('crm-todos-header'))
      .getAllByText(/./)
      .map((el) => el.textContent)
    expect(headers).toEqual(['件名', '期日', '状況', '関連', '名前', '担当'])
  })

  it('期限切れ・今日・今後・期日なしの 4 つに分け、件数を添える（既定は自分の未完了だけ）', () => {
    setup()
    expect(headings()).toEqual(['期限切れ（1 件）', '今日（1 件）', '今後（1 件）', '期日なし（1 件）'])
    expect(rowIds()).toEqual(['over', 'today', 'later', 'none'])
  })

  it('行動（Event）は ToDo タブに出さず、件数にも入れない', () => {
    setup({ activities: [...ACTIVITIES, event({ id: 'ev', subject: '打ち合わせ', owner_id: ME })] })
    expect(screen.queryByTestId('crm-todo-row-ev')).toBeNull()
    expect(headings()).toEqual(['期限切れ（1 件）', '今日（1 件）', '今後（1 件）', '期日なし（1 件）'])
    fireEvent.click(screen.getByRole('button', { name: '全員' }))
    expect(screen.queryByTestId('crm-todo-row-ev')).toBeNull()
  })

  it('空のグループには「ありません」を出す', () => {
    setup({ activities: [ACTIVITIES[0]] })
    expect(headings()).toEqual(['期限切れ（1 件）', '今日（0 件）', '今後（0 件）', '期日なし（0 件）'])
    expect(screen.getAllByText('ありません。')).toHaveLength(3)
  })

  it('行に 件名・期日（月/日）・状況（表示名）・関連（商談・取引先）・名前（責任者）・担当 を出す', () => {
    setup()
    const cells = within(screen.getByTestId('crm-todo-row-over'))
      .getAllByText(/./)
      .map((el) => el.textContent)
    expect(cells).toEqual(['期限切れの件', '12/01', '未着手', '基幹刷新', '佐藤 花子', '田中'])
    expect(within(screen.getByTestId('crm-todo-row-today')).getByText('株式会社アルファ')).toBeInTheDocument()
    expect(within(screen.getByTestId('crm-todo-row-later')).getByText('進行中')).toBeInTheDocument()
  })

  it('期限切れの期日は赤で出す', () => {
    setup()
    expect(within(screen.getByTestId('crm-todo-row-over')).getByText('12/01')).toHaveClass('text-red-600')
    expect(within(screen.getByTestId('crm-todo-row-later')).getByText('12/10')).not.toHaveClass('text-red-600')
  })

  it('担当を「全員」にすると、ほかの人の ToDo も出る。自分に戻せる', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '全員' }))
    expect(rowIds()).toEqual(['over', 'today', 'later', 'none', 'other'])
    fireEvent.click(screen.getByRole('button', { name: '自分' }))
    expect(rowIds()).toEqual(['over', 'today', 'later', 'none'])
  })

  it('「完了」に切り替えると、直近 30 日に完了したものだけ出す', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '完了（30日）' }))
    expect(headings()).toEqual(['完了した ToDo（1 件）'])
    expect(rowIds()).toEqual(['done'])
  })

  it('初めて読み込む間だけ骨組みを出す。1 件も無ければ作り方を案内する', () => {
    const { unmount } = setup({ activities: [], pending: true })
    expect(screen.getByTestId('crm-todos-skeleton')).toBeInTheDocument()
    unmount()
    setup({ activities: [] })
    expect(screen.getByText(/ToDo がまだありません/)).toBeInTheDocument()
  })
})

describe('TodosClient — 未完了は、全件とは別に読んだ未完了の一覧から出す', () => {
  const OLD_OPEN = todo({ id: 'ancient', subject: '1 年前から残っている件', activity_date: '2025-12-01', owner_id: ME })

  it('useCrmActivities には withOpen を渡す', () => {
    setup()
    expect(mockActivities).toHaveBeenCalledWith(expect.objectContaining({ withOpen: true }))
  })

  it('全件（新しい順 10,000 件）に入らない古い未完了の ToDo も、「未完了」に出る', () => {
    setup({ activities: ACTIVITIES, openActivities: [OLD_OPEN, ...ACTIVITIES.filter((a) => !a.is_closed)] })
    expect(screen.getByTestId('crm-todo-row-ancient')).toBeInTheDocument()
    expect(headings()[0]).toBe('期限切れ（2 件）')
  })

  it('「完了」の見方は全件から出す（未完了の一覧は使わない）', () => {
    setup({ activities: ACTIVITIES, openActivities: [OLD_OPEN] })
    fireEvent.click(screen.getByRole('button', { name: '完了（30日）' }))
    expect(rowIds()).toEqual(['done'])
  })

  it('未完了の一覧を初めて読む間は、骨組みを出す', () => {
    setup({ activities: ACTIVITIES, openActivities: [], openPending: true })
    expect(screen.getByTestId('crm-todos-skeleton')).toBeInTheDocument()
  })

  it('未完了の一覧を読めなかったら、そう伝える', () => {
    setup({ activities: ACTIVITIES, openActivities: [], openLoadingError: true })
    expect(screen.getByText(/ToDo を読み込めませんでした/)).toBeInTheDocument()
  })

  it('未完了の一覧が上限で打ち切られたら、そう伝える（全件の打ち切りとは別）', () => {
    setup({ openTruncated: true })
    expect(screen.getByText(/未完了の ToDo は、期日の早い 10,000 件までを表示しています/)).toBeInTheDocument()
  })

  it('全件が打ち切られたときの断りは、完了の見方で出す', () => {
    setup({ truncated: true })
    expect(screen.queryByText(/作った新しい 10,000 件までを表示しています/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '完了（30日）' }))
    expect(screen.getByText(/作った新しい 10,000 件までを表示しています/)).toBeInTheDocument()
  })
})

describe('TodosClient — 完了（ワンクリック）', () => {
  it('左の四角を押すと、その場で完了の状況にする。行は選ばない', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '「今日の件」を完了にする' }))
    expect(updateActivity).toHaveBeenCalledWith('today', { status: 'completed' })
    expect(setInspector).not.toHaveBeenCalledWith(expect.anything())
  })

  it('完了の一覧では、四角を押すと未完了（既定の状況）に戻る', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '完了（30日）' }))
    fireEvent.click(screen.getByRole('button', { name: '「終わった件」を未完了に戻す' }))
    expect(updateActivity).toHaveBeenCalledWith('done', { status: 'not_started' })
  })

  it('見るだけの人には、四角を押せない形で出す', () => {
    setup({ canWrite: false })
    expect(screen.getByRole('button', { name: '「今日の件」を完了にする' })).toBeDisabled()
  })
})

describe('TodosClient — 完了のあとの「次の ToDo を作る」', () => {
  const nextAction = () => {
    const call = vi.mocked(toast).mock.calls.find(([, opts]) => (opts as { action?: unknown } | undefined)?.action)
    return (call?.[1] as { action: { label: string; onClick: () => void } } | undefined)?.action
  }

  it('同じ関連先に未完了の ToDo が他に無ければ、完了のあとに出す。押すと関連先を引き継いで作り、Inspector を開く', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '「今日の件」を完了にする' }))
    await waitFor(() => expect(nextAction()).toBeDefined())
    expect(nextAction()!.label).toBe('次の ToDo を作る')
    nextAction()!.onClick()
    await waitFor(() =>
      expect(createTodo).toHaveBeenCalledWith({ subject: NEXT_TODO_SUBJECT, owner_id: ME, what_account_id: 'a1' })
    )
    await waitFor(() => expect(setInspector).toHaveBeenCalled())
  })

  it('商談と責任者も引き継ぐ', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '「期限切れの件」を完了にする' }))
    await waitFor(() => expect(nextAction()).toBeDefined())
    nextAction()!.onClick()
    await waitFor(() =>
      expect(createTodo).toHaveBeenCalledWith({
        subject: NEXT_TODO_SUBJECT,
        owner_id: ME,
        what_opportunity_id: 'p1',
        who_contact_id: 'c1',
      })
    )
  })

  it('同じ商談に未完了の ToDo が他にあれば出さない', async () => {
    const twin = todo({ id: 'twin', subject: '同じ商談の別件', owner_id: 'u-yamada', what_opportunity_id: 'p1', account_id: null })
    setup({ activities: [...ACTIVITIES, twin] })
    fireEvent.click(screen.getByRole('button', { name: '「期限切れの件」を完了にする' }))
    await waitFor(() => expect(updateActivity).toHaveBeenCalled())
    expect(nextAction()).toBeUndefined()
  })

  it('完了の一覧から未完了に戻したときは出さない', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '完了（30日）' }))
    fireEvent.click(screen.getByRole('button', { name: '「終わった件」を未完了に戻す' }))
    await waitFor(() => expect(updateActivity).toHaveBeenCalled())
    expect(nextAction()).toBeUndefined()
  })

  it('完了にできなかったときは出さない', async () => {
    updateActivity.mockRejectedValueOnce(new Error('失敗'))
    setup()
    fireEvent.click(screen.getByRole('button', { name: '「今日の件」を完了にする' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(nextAction()).toBeUndefined()
  })

  it('未完了の一覧が打ち切られているときは、判定できないので出さない', async () => {
    setup({ openTruncated: true })
    fireEvent.click(screen.getByRole('button', { name: '「今日の件」を完了にする' }))
    await waitFor(() => expect(updateActivity).toHaveBeenCalled())
    expect(nextAction()).toBeUndefined()
  })

  it('未完了の一覧がまだ読み込み中のときは、判定できないので出さない', async () => {
    setup({ openPending: true, pending: false })
    fireEvent.click(screen.getByRole('button', { name: '「今日の件」を完了にする' }))
    await waitFor(() => expect(updateActivity).toHaveBeenCalled())
    expect(nextAction()).toBeUndefined()
  })

  it('未完了の一覧の取得に失敗しているときは、判定できないので出さない', async () => {
    setup({ openLoadingError: true })
    fireEvent.click(screen.getByRole('button', { name: '「今日の件」を完了にする' }))
    await waitFor(() => expect(updateActivity).toHaveBeenCalled())
    expect(nextAction()).toBeUndefined()
  })
})

describe('TodosClient — 作成（上の 1 行）', () => {
  it('件名を打って Enter で作る。担当は自分。入力欄は空に戻り、Inspector が開く', async () => {
    setup()
    const input = screen.getByLabelText('ToDo の件名を入力')
    fireEvent.change(input, { target: { value: '資料を送る' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(createTodo).toHaveBeenCalledWith({ subject: '資料を送る', owner_id: ME })
    expect(input).toHaveValue('')
    await vi.waitFor(() => expect(setInspector).toHaveBeenCalled())
  })

  it('件名が空のまま・日本語の変換を確定する Enter では作らない', () => {
    setup()
    const input = screen.getByLabelText('ToDo の件名を入力')
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.change(input, { target: { value: 'しりょう' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(createTodo).not.toHaveBeenCalled()
  })

  it('見るだけの人には作成欄を出さない', () => {
    setup({ canWrite: false })
    expect(screen.queryByLabelText('ToDo の件名を入力')).toBeNull()
  })
})

describe('TodosClient — Inspector', () => {
  it('行を押すと、右の Inspector にその ToDo が出る（関連先つき）', () => {
    setup()
    expect(setInspector).not.toHaveBeenCalledWith(expect.anything())
    fireEvent.click(screen.getByTestId('crm-todo-row-over'))
    const last = setInspector.mock.calls[setInspector.mock.calls.length - 1][0]
    render(<>{last}</>)
    expect(screen.getByTestId('crm-activity-inspector')).toBeInTheDocument()
    expect(screen.getByLabelText('件名')).toHaveValue('期限切れの件')
    expect(within(screen.getByTestId('crm-activity-inspector')).getByRole('button', { name: /基幹刷新/ })).toBeInTheDocument()
  })

  it('全件に入らない古い未完了の ToDo も、Inspector に出せる（未完了の一覧からも探す）', () => {
    const ancient = todo({ id: 'ancient', subject: '1 年前から残っている件', activity_date: '2025-12-01', owner_id: ME })
    searchParamsRef.current = new URLSearchParams('todo=ancient')
    setup({ activities: ACTIVITIES, openActivities: [ancient, ...ACTIVITIES.filter((a) => !a.is_closed)] })
    const last = setInspector.mock.calls[setInspector.mock.calls.length - 1][0]
    expect(last).not.toBeNull()
    render(<>{last}</>)
    expect(screen.getByLabelText('件名')).toHaveValue('1 年前から残っている件')
    // Inspector が読む活動も、未完了の一覧つきで読む（開いた ToDo が全件に無くても出せるように）
    expect(mockActivities).toHaveBeenCalledWith(expect.objectContaining({ withOpen: true }))
  })

  it('URL の ?todo= で開いた行を Inspector に出す', () => {
    searchParamsRef.current = new URLSearchParams('todo=later')
    setup()
    const last = setInspector.mock.calls[setInspector.mock.calls.length - 1][0]
    render(<>{last}</>)
    expect(screen.getByLabelText('件名')).toHaveValue('来週の件')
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

describe('TodosClient — CSV で書き出す', () => {
  it('見ている行（自分の未完了）の全件を書き出す。関連先・責任者は uuid と名前（メール）の両方', async () => {
    setup()
    const button = screen.getByRole('button', { name: 'CSV で書き出す' })
    const shown = rowIds().length
    expect(button).toHaveAttribute('title', expect.stringContaining(`${shown} 件`))
    fireEvent.click(button)
    const { fileName, headers, rows, cell } = await exportedCsv()
    expect(fileName).toMatch(/^crm-task-\d{8}-\d{4}\.csv$/)
    expect(rows).toHaveLength(shown)

    const today = rows.findIndex((_, i) => cell(i, 'Id') === 'today')
    expect(cell(today, 'WhatId')).toBe('a1')
    expect(cell(today, 'Account.Name')).toBe('株式会社アルファ')

    expect(cell(today, 'What.Type')).toBe('Account')

    // 商談に付いた ToDo は、WhatId に商談の uuid・What.Type=Opportunity・Opportunity.Name に名前
    const over = rows.findIndex((_, i) => cell(i, 'Id') === 'over')
    expect(cell(over, 'WhatId')).toBe('p1')
    expect(cell(over, 'What.Type')).toBe('Opportunity')
    expect(cell(over, 'Opportunity.Name')).toBe('基幹刷新')
    expect(cell(over, 'WhoId')).toBe('c1')
    expect(cell(over, 'Who.Type')).toBe('Contact')
    expect(headers.indexOf('WhoId')).toBeLessThan(headers.indexOf('Who.Email'))
  })

  it('相手がリードの ToDo は、WhoId にリードの uuid・Who.Type=Lead・Who.Email に手元にあるリードのメール', async () => {
    cachedLeads = [{ id: 'l1', email: 'lead@example.com' }]
    setup({ activities: [todo({ id: 'lead-todo', subject: 'リードへ連絡', owner_id: ME, who_lead_id: 'l1', who_contact_id: null })] })
    fireEvent.click(screen.getByRole('button', { name: 'CSV で書き出す' }))
    const { rows, cell } = await exportedCsv()
    expect(cell(0, 'WhoId')).toBe('l1')
    expect(cell(0, 'Who.Type')).toBe('Lead')
    expect(cell(0, 'Who.Email')).toBe('lead@example.com')
    expect(rows).toHaveLength(1)
  })

  it('リードが手元に無ければ Who.Email は空（uuid・種類の列は出る。ここでは読みに行かない）', async () => {
    cachedLeads = []
    setup({ activities: [todo({ id: 'lead-todo', subject: 'リードへ連絡', owner_id: ME, who_lead_id: 'l1', who_contact_id: null })] })
    fireEvent.click(screen.getByRole('button', { name: 'CSV で書き出す' }))
    const { cell } = await exportedCsv()
    expect(cell(0, 'WhoId')).toBe('l1')
    expect(cell(0, 'Who.Email')).toBe('')
  })

  it('「完了」の見方では、完了した ToDo だけを書き出す', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '完了（30日）' }))
    fireEvent.click(screen.getByRole('button', { name: 'CSV で書き出す' }))
    const { rows, cell } = await exportedCsv()
    expect(rows.map((_, i) => cell(i, 'Id'))).toEqual(['done'])
  })

  it('0 件のときは押せない', () => {
    setup({ activities: [], openActivities: [] })
    expect(screen.getByRole('button', { name: 'CSV で書き出す' })).toBeDisabled()
  })

  it('見るだけの人でも押せる', () => {
    setup({ canWrite: false })
    expect(screen.getByRole('button', { name: 'CSV で書き出す' })).toBeEnabled()
  })
})

function lastInspector(): React.ReactNode {
  const calls = setInspector.mock.calls
  return calls[calls.length - 1]?.[0] ?? null
}

describe('TodosClient — まとめて変更（選択モード）', () => {
  it('編集できない人には「まとめて変更」ボタンが出ない', () => {
    setup({ canWrite: false })
    expect(screen.queryByRole('button', { name: 'まとめて変更' })).toBeNull()
  })

  it('ボタンを押して行を押すと、行が選ばれた状態になる。Inspector は開かない', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    fireEvent.click(screen.getByTestId('crm-todo-row-over'))
    expect(screen.getByRole('checkbox', { name: '期限切れの件' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('checkbox', { name: '今日の件' })).toHaveAttribute('aria-checked', 'false')
    expect(lastInspector()).toBeNull()
    // もう一度押すと外れる
    fireEvent.click(screen.getByTestId('crm-todo-row-over'))
    expect(screen.getByRole('checkbox', { name: '期限切れの件' })).toHaveAttribute('aria-checked', 'false')
  })

  it('2 行選んで担当をまとめて変えると、updateActivity を 2 行それぞれに呼ぶ', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    fireEvent.click(screen.getByTestId('crm-todo-row-over'))
    fireEvent.click(screen.getByTestId('crm-todo-row-today'))
    expect(screen.getByText('2 件選択')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: ME } })
    await waitFor(() => expect(updateActivity).toHaveBeenCalledTimes(2))
    expect(updateActivity).toHaveBeenCalledWith('over', { owner_id: ME }, expect.objectContaining({ requireRow: true }))
    expect(updateActivity).toHaveBeenCalledWith('today', { owner_id: ME }, expect.objectContaining({ requireRow: true }))
  })

  it('「選択をやめる」でバーが消え、行は元の押すと Inspector が開く形に戻る', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    expect(screen.getByRole('region', { name: 'まとめて変更' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '選択をやめる' }))
    expect(screen.queryByRole('region', { name: 'まとめて変更' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: '期限切れの件' })).toBeNull()
    fireEvent.click(screen.getByTestId('crm-todo-row-over'))
    expect(lastInspector()).not.toBeNull()
  })

  it('選択モード中は、行の完了の四角を隠す（四角は 1 つだけ）', () => {
    setup()
    expect(screen.getByRole('button', { name: '「今日の件」を完了にする' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    expect(screen.queryByRole('button', { name: '「今日の件」を完了にする' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '選択をやめる' }))
    expect(screen.getByRole('button', { name: '「今日の件」を完了にする' })).toBeInTheDocument()
  })
})
