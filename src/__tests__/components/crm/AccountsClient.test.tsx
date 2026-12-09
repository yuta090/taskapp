import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, waitFor, act } from '@testing-library/react'
import { toast } from 'sonner'
import { AccountsClient } from '@/app/(internal)/[orgId]/project/[spaceId]/crm/accounts/AccountsClient'
import type { CrmAccount } from '@/types/database'
import { parseCsv } from '@/lib/crm/csv'
import { notifyUrlSearchChanged } from '@/components/crm/urlSearchStore'

/**
 * 取引先タブ（一覧 + Inspector）。
 * 検索は手元の全件、作成は上の 1 行（Enter）、似た取引先は止めずに出す、
 * 見るだけの人には作成欄も入力欄も出さない。
 */

const ME = 'u-me'

const mockPerms = vi.fn()
const mockMine = vi.fn()
const mockAccounts = vi.fn()
const mockContacts = vi.fn()
const mockSpaceAccess = vi.fn()
const mockMembers = vi.fn()
const setInspector = vi.fn()
const createAccount = vi.fn()
const updateAccount = vi.fn()
const archiveAccount = vi.fn()
const deleteAccount = vi.fn()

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
  // 一覧の外の取引先を 1 件だけ読むフック（この画面のテストでは、一覧にある取引先だけ開くので、見つからない結果で足りる）
  useCrmAccountById: () => ({ account: null, isPending: false }),
  CRM_ACCOUNTS_MAX_ROWS: 5000,
}))
// 上限を超えた space のサーバー検索（通信はしない。呼ばれ方と、返す結果をテストが決める）
const searchCalls: Array<{ kind: string; query: string; enabled: boolean }> = []
const searchState: { data: unknown[] | undefined; hasMore: boolean; isPlaceholderData: boolean } = {
  data: undefined,
  hasMore: false,
  isPlaceholderData: false,
}
vi.mock('@/lib/hooks/useCrmServerSearch', () => ({
  useCrmServerSearch: (kind: string, _spaceId: string, query: string, { enabled }: { enabled: boolean }) => {
    searchCalls.push({ kind, query, enabled })
    return {
      data: enabled ? searchState.data : undefined,
      hasMore: enabled ? searchState.hasMore : false,
      isPlaceholderData: enabled ? searchState.isPlaceholderData : false,
      isFetching: false,
      isError: false,
    }
  },
}))
vi.mock('@/lib/hooks/useCrmContacts', () => ({ useCrmContacts: (...a: unknown[]) => mockContacts(...a) }))
// 商談（Inspector が取引先の「商談」の節に使う。この画面の対象ではないので空で足りる）
vi.mock('@/lib/hooks/useCrmOpportunities', () => ({
  useCrmOpportunities: () => ({
    opportunities: [],
    isPending: false,
    isLoadingError: false,
    error: null,
    truncated: false,
    createOpportunity: vi.fn(),
    updateOpportunity: vi.fn(),
    deleteOpportunity: vi.fn(),
  }),
}))
vi.mock('@/lib/hooks/useCrmActivities', () => ({
  useCrmActivities: () => ({
    activities: [],
    isPending: false,
    isLoadingError: false,
    error: null,
    truncated: false,
    createTodo: vi.fn(),
    createEvent: vi.fn(),
    updateActivity: vi.fn(),
    deleteActivity: vi.fn(),
  }),
}))
vi.mock('@/lib/hooks/useCrmTaskStatuses', () => ({
  useCrmTaskStatuses: () => ({
    statuses: [],
    defaultStatus: null,
    closedStatus: null,
    statusLabels: new Map(),
    isPending: false,
    isLoadingError: false,
    error: null,
  }),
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
const mockParams = vi.hoisted(() => ({ value: '' }))
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(mockParams.value) }))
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

function acc(over: Partial<CrmAccount>): CrmAccount {
  return {
    id: 'a?',
    space_id: 's1',
    org_id: 'o1',
    sf_id: null,
    custom_fields: {},
    created_by: ME,
    updated_by: ME,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    name: '',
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

const ACCOUNTS: CrmAccount[] = [
  acc({ id: 'a1', name: '株式会社アルファ', name_kana: 'アルファ', account_number: '0012', phone: '03-1111-2222', phone_digits: '0311112222', owner_id: 'u-yamada' }),
  acc({ id: 'a2', name: 'ベータ商事', name_kana: 'ベータショウジ', account_number: '0013', phone: '06-3333-4444', phone_digits: '0633334444', owner_id: ME }),
  acc({ id: 'a3', name: '昔のガンマ', archived_at: '2026-10-01T00:00:00Z', owner_id: ME }),
]

function setup(opts: { canWrite?: boolean; canRead?: boolean; canManage?: boolean; accounts?: CrmAccount[]; pending?: boolean; truncated?: boolean } = {}) {
  const { canWrite = true, canRead = true, canManage = false, accounts = ACCOUNTS, pending = false, truncated = false } = opts
  mockPerms.mockReturnValue({ enabledForOrg: true, canManage, meId: ME })
  mockMine.mockReturnValue({
    rows: canRead ? [{ space_id: 's1', can_write: canWrite }] : [],
    isPending: false,
    isLoadingError: false,
  })
  mockAccounts.mockReturnValue({
    accounts,
    isPending: pending,
    isLoadingError: false,
    error: null,
    truncated,
    createAccount,
    updateAccount,
    archiveAccount,
    deleteAccount,
  })
  mockContacts.mockReturnValue({
    contacts: [],
    isPending: false,
    isLoadingError: false,
    error: null,
    truncated: false,
    createContact: vi.fn(),
    updateContact: vi.fn(),
    deleteContact: vi.fn(),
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
  return render(<AccountsClient orgId="o1" spaceId="s1" />)
}

function lastInspector(): React.ReactNode {
  const calls = setInspector.mock.calls
  return calls[calls.length - 1]?.[0] ?? null
}

/** ブラウザの URL のクエリを書き換えて、購読している画面に知らせる（LeftNav のリンクで来た・ブラウザの戻る、と同じ経路） */
async function setBrowserSearch(search: string) {
  await act(async () => {
    window.history.pushState(null, '', `/${search}`)
    notifyUrlSearchChanged()
    await Promise.resolve()
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockParams.value = ''
  window.history.replaceState(null, '', '/')
  searchCalls.length = 0
  searchState.data = undefined
  searchState.hasMore = false
  searchState.isPlaceholderData = false
  createAccount.mockImplementation(async (input: { name: string }) => acc({ id: 'new1', name: input.name }))
  updateAccount.mockResolvedValue(undefined)
  archiveAccount.mockResolvedValue(undefined)
  deleteAccount.mockResolvedValue(undefined)
})

describe('AccountsClient — 一覧', () => {
  it('アーカイブ済みを除いて並べ、件数を出す', () => {
    setup()
    expect(screen.getByText('株式会社アルファ')).toBeInTheDocument()
    expect(screen.getByText('ベータ商事')).toBeInTheDocument()
    expect(screen.queryByText('昔のガンマ')).toBeNull()
    expect(screen.getByText('2 件')).toBeInTheDocument()
  })

  it('「アーカイブも表示」を付けるとアーカイブ済みも出る', () => {
    setup()
    fireEvent.click(screen.getByRole('checkbox', { name: 'アーカイブも表示' }))
    expect(screen.getByText('昔のガンマ')).toBeInTheDocument()
    expect(screen.getByText('3 件')).toBeInTheDocument()
  })

  it('「アーカイブも表示」も見方に入る（付けると、その見方の名前がボタンに出る・当てると付く）', () => {
    mockSavedViews.views = [{ id: 'v1', name: 'アーカイブ込み', sobject: 'Account', filters: { archived: '1' } }]
    setup()
    expect(screen.queryByRole('button', { name: /アーカイブ込み/ })).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'アーカイブも表示' }))
    expect(screen.getByRole('button', { name: /アーカイブ込み（見方）/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: 'アーカイブも表示' }))
    fireEvent.click(screen.getByRole('button', { name: /見方/ }))
    fireEvent.click(screen.getByRole('button', { name: 'アーカイブ込み' }))
    expect(screen.getByRole('checkbox', { name: 'アーカイブも表示' })).toBeChecked()
    mockSavedViews.views = []
  })

  it('番号・電話・担当・更新日（日本時間）を行に出す', () => {
    setup()
    const row = screen.getByTestId('crm-account-row-a1')
    expect(within(row).getByText('0012')).toBeInTheDocument()
    expect(within(row).getByText('03-1111-2222')).toBeInTheDocument()
    expect(within(row).getByText('山田')).toBeInTheDocument()
    expect(within(row).getByText('12/01')).toBeInTheDocument()
  })

  it('検索は手元の全件に対して。名前・フリガナ・番号・電話で絞れる', () => {
    setup()
    const box = screen.getByRole('searchbox', { name: '取引先を絞り込む' })
    fireEvent.change(box, { target: { value: 'ベータ' } })
    expect(screen.queryByText('株式会社アルファ')).toBeNull()
    expect(screen.getByText('ベータ商事')).toBeInTheDocument()

    fireEvent.change(box, { target: { value: '0012' } })
    expect(screen.getByText('株式会社アルファ')).toBeInTheDocument()
    expect(screen.queryByText('ベータ商事')).toBeNull()

    fireEvent.change(box, { target: { value: '0633334444' } })
    expect(screen.getByText('ベータ商事')).toBeInTheDocument()
  })

  it('担当の絞り込み: 自分・全員・担当者', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '自分' }))
    expect(screen.queryByText('株式会社アルファ')).toBeNull()
    expect(screen.getByText('ベータ商事')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '全員' }))
    expect(screen.getByText('株式会社アルファ')).toBeInTheDocument()

    fireEvent.change(screen.getByRole('combobox', { name: '担当者を選ぶ' }), { target: { value: 'u-yamada' } })
    expect(screen.getByText('株式会社アルファ')).toBeInTheDocument()
    expect(screen.queryByText('ベータ商事')).toBeNull()
  })

  it('初めて読み込む間だけ骨組みを出す。2 回目以降（キャッシュあり）は出さない', () => {
    const { unmount } = setup({ pending: true, accounts: [] })
    expect(screen.getByTestId('crm-accounts-skeleton')).toBeInTheDocument()
    unmount()
    setup({ pending: false })
    expect(screen.queryByTestId('crm-accounts-skeleton')).toBeNull()
  })

  it('1 件も無いときは、作り方を案内する', () => {
    setup({ accounts: [] })
    expect(screen.getByText(/取引先がまだありません/)).toBeInTheDocument()
  })

  it('絞り込みで 0 件になったら、そう伝える', () => {
    setup()
    fireEvent.change(screen.getByRole('searchbox', { name: '取引先を絞り込む' }), { target: { value: 'ぜんぜん無い名前' } })
    expect(screen.getByText('条件に合う取引先はありません')).toBeInTheDocument()
  })
})

describe('AccountsClient — 作成（上の 1 行）', () => {
  it('Enter で作る。担当は自分。入力欄は空に戻る', async () => {
    setup()
    const input = screen.getByPlaceholderText('取引先名を入力して Enter')
    fireEvent.change(input, { target: { value: '  新しい会社  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(createAccount).toHaveBeenCalledWith({ name: '新しい会社', owner_id: ME })
    expect(input).toHaveValue('')
    await waitFor(() => expect(setInspector).toHaveBeenCalled())
  })

  it('空のまま Enter では作らない', () => {
    setup()
    const input = screen.getByPlaceholderText('取引先名を入力して Enter')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(createAccount).not.toHaveBeenCalled()
  })

  it('日本語の変換を確定する Enter では作らない', () => {
    setup()
    const input = screen.getByPlaceholderText('取引先名を入力して Enter')
    fireEvent.change(input, { target: { value: 'あるふぁ' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(createAccount).not.toHaveBeenCalled()
  })

  it('似た取引先を下に出す（名前・フリガナ・電話）。止めずに、そのまま作れる', () => {
    setup()
    const input = screen.getByPlaceholderText('取引先名を入力して Enter')
    fireEvent.change(input, { target: { value: '(株)アルファ' } })
    const similar = screen.getByTestId('crm-similar-accounts')
    expect(within(similar).getByText('株式会社アルファ')).toBeInTheDocument()
    expect(within(similar).getByText('アルファ')).toBeInTheDocument()
    expect(within(similar).getByText('03-1111-2222')).toBeInTheDocument()

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(createAccount).toHaveBeenCalledWith({ name: '(株)アルファ', owner_id: ME })
  })

  it('似ていなければ出さない', () => {
    setup()
    fireEvent.change(screen.getByPlaceholderText('取引先名を入力して Enter'), { target: { value: '全然ちがう会社' } })
    expect(screen.queryByTestId('crm-similar-accounts')).toBeNull()
  })

  it('作成に失敗したら、入力した名前を入力欄へ戻す', async () => {
    createAccount.mockRejectedValueOnce(new Error('boom'))
    setup()
    const input = screen.getByPlaceholderText('取引先名を入力して Enter')
    fireEvent.change(input, { target: { value: '失敗する会社' } })
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
    })
    await waitFor(() => expect(input).toHaveValue('失敗する会社'))
  })
})

describe('AccountsClient — 見るだけの人', () => {
  it('作成欄を出さない', () => {
    setup({ canWrite: false })
    expect(screen.queryByPlaceholderText('取引先名を入力して Enter')).toBeNull()
    expect(screen.getByText('株式会社アルファ')).toBeInTheDocument()
  })

  it('行を押すと Inspector に出るが、入力欄は無い', () => {
    setup({ canWrite: false })
    fireEvent.click(screen.getByTestId('crm-account-row-a1'))
    render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-account-inspector')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('combobox', { name: '担当' })).toBeNull()
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
  })

  it('1 件も無いときも、作り方の案内は出さない', () => {
    setup({ canWrite: false, accounts: [] })
    expect(screen.queryByText(/上の欄に名前を入れて/)).toBeNull()
  })
})

describe('AccountsClient — Inspector', () => {
  it('一覧を開いたまま URL の ?account= だけが変わったら（LeftNav のリンク）、その取引先の Inspector に切り替わる', async () => {
    setup()
    expect(lastInspector()).toBeNull()
    await setBrowserSearch('?account=a2')
    const first = render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('取引先名')).toHaveValue('ベータ商事')
    first.unmount()

    // 別の取引先へのリンク
    await setBrowserSearch('?account=a1')
    render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('取引先名')).toHaveValue('株式会社アルファ')
  })

  it('ブラウザの戻る（?account= が消える）で Inspector が閉じる', async () => {
    mockParams.value = 'account=a2'
    window.history.replaceState(null, '', '/?account=a2')
    setup()
    const first = render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('取引先名')).toHaveValue('ベータ商事')
    first.unmount()
    await setBrowserSearch('')
    expect(lastInspector()).toBeNull()
  })

  it('Inspector を閉じた直後に、同じ取引先の LeftNav のリンクを押すと、もう一度開く（閉じる処理は Next.js の URL を変えないので、ブラウザの URL を見て追う）', async () => {
    mockParams.value = 'account=a2'
    window.history.replaceState(null, '', '/?account=a2')
    setup()
    const first = render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('取引先名')).toHaveValue('ベータ商事')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '閉じる' }))
      await Promise.resolve()
    })
    first.unmount()
    expect(lastInspector()).toBeNull()
    expect(window.location.search).toBe('')

    // Next.js の useSearchParams は ?account=a2 のまま（閉じる処理が知らせていない）。そこへ同じリンクで入り直す
    await setBrowserSearch('?account=a2')
    render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('取引先名')).toHaveValue('ベータ商事')
  })

  it('行を押すと、右の Inspector にその取引先が出る（編集できる人は入力欄つき）', () => {
    setup()
    expect(lastInspector()).toBeNull()
    fireEvent.click(screen.getByTestId('crm-account-row-a2'))
    render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('取引先名')).toHaveValue('ベータ商事')
  })

  it('Inspector で直すと updateAccount を呼ぶ', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-account-row-a2'))
    render(<>{lastInspector()}</>)
    const phone = screen.getByLabelText('電話')
    fireEvent.change(phone, { target: { value: '06-9999-0000' } })
    fireEvent.blur(phone)
    expect(updateAccount).toHaveBeenCalledWith('a2', { phone: '06-9999-0000' })
  })

  it('削除は付けられる人だけ。消したら Inspector を閉じる', async () => {
    setup({ canManage: true })
    fireEvent.click(screen.getByTestId('crm-account-row-a2'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '削除する' }))
    })
    expect(deleteAccount).toHaveBeenCalledWith('a2')
    await waitFor(() => expect(lastInspector()).toBeNull())
  })

  it('商談がある取引先を消そうとして DB に断られたら（外部キー違反）、理由が分かる言葉で伝え、Inspector は開いたまま', async () => {
    // 手元の商談の読み込みが間に合わず、画面側の「削除できません」を通り抜けた場合
    deleteAccount.mockRejectedValueOnce(Object.assign(new Error('violates foreign key constraint'), { code: '23503' }))
    setup({ canManage: true })
    fireEvent.click(screen.getByTestId('crm-account-row-a2'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '削除する' }))
    })
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('商談がある取引先は削除できません'))
    expect(lastInspector()).not.toBeNull()
  })

  it('編集できても付けられない人には、削除が出ない', () => {
    setup({ canManage: false })
    fireEvent.click(screen.getByTestId('crm-account-row-a2'))
    render(<>{lastInspector()}</>)
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
  })

  it('閉じるを押すと Inspector を閉じる', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-account-row-a2'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }))
    expect(lastInspector()).toBeNull()
  })

  it('画面を離れるとき、Inspector を空にする', () => {
    const { unmount } = setup()
    unmount()
    expect(lastInspector()).toBeNull()
  })
})

describe('AccountsClient — 上限を超えた space のサーバー検索', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const lastSearch = () => searchCalls[searchCalls.length - 1]
  const OLD = acc({ id: 'old1', name: '古い山田商店', owner_id: ME })

  it('上限内の space では、検索してもサーバーに問い合わせない（手元で絞る）', () => {
    setup({ truncated: false })
    fireEvent.change(screen.getByRole('searchbox', { name: '取引先を絞り込む' }), { target: { value: 'ベータ' } })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(searchCalls.every((c) => !c.enabled)).toBe(true)
    expect(screen.getByText('ベータ商事')).toBeInTheDocument()
    expect(screen.queryByTestId('crm-server-searching')).toBeNull()
    expect(screen.queryByTestId('crm-server-search-has-more')).toBeNull()
  })

  it('上限を超えていても、検索語が 1 文字のうちは問い合わせない', () => {
    setup({ truncated: true })
    fireEvent.change(screen.getByRole('searchbox', { name: '取引先を絞り込む' }), { target: { value: 'ベ' } })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(searchCalls.every((c) => !c.enabled)).toBe(true)
  })

  it('上限を超えた space で 2 文字以上を打つと、少し待ってからサーバーに問い合わせる（打鍵ごとには投げない）', () => {
    setup({ truncated: true })
    const box = screen.getByRole('searchbox', { name: '取引先を絞り込む' })
    fireEvent.change(box, { target: { value: '山田' } })
    expect(lastSearch().enabled).toBe(false)

    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(lastSearch()).toMatchObject({ kind: 'accounts', query: '山田', enabled: true })
  })

  it('サーバーの結果を一覧に出す（手元に無い古い取引先も出る）', () => {
    searchState.data = [OLD]
    setup({ truncated: true })
    fireEvent.change(screen.getByRole('searchbox', { name: '取引先を絞り込む' }), { target: { value: '山田' } })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText('古い山田商店')).toBeInTheDocument()
    expect(screen.queryByText('株式会社アルファ')).toBeNull()
  })

  it('サーバーの結果にも、担当の絞り込みを手元で重ねる', () => {
    searchState.data = [OLD, acc({ id: 'old2', name: '山田の別会社', owner_id: 'u-yamada' })]
    setup({ truncated: true })
    fireEvent.change(screen.getByRole('searchbox', { name: '取引先を絞り込む' }), { target: { value: '山田' } })
    fireEvent.click(screen.getByRole('button', { name: '自分' }))
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByText('古い山田商店')).toBeInTheDocument()
    expect(screen.queryByText('山田の別会社')).toBeNull()
  })

  it('検索中の表示を出し、200 件を超えるときは検索語を足すよう伝える', () => {
    searchState.data = [OLD]
    searchState.hasMore = true
    setup({ truncated: true })
    fireEvent.change(screen.getByRole('searchbox', { name: '取引先を絞り込む' }), { target: { value: '山田' } })
    // 打った直後はまだ待っている間（サーバーで検索しています）
    expect(screen.getByTestId('crm-server-searching')).toHaveTextContent('サーバーで検索しています')

    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.getByTestId('crm-server-search-has-more')).toHaveTextContent(
      '該当が多いため先頭 200 件を表示しています。検索語を足してください'
    )
  })

  it('前の検索語の結果を出している間は、「多い」の案内を出さない', () => {
    searchState.data = [OLD]
    searchState.hasMore = true
    searchState.isPlaceholderData = true
    setup({ truncated: true })
    fireEvent.change(screen.getByRole('searchbox', { name: '取引先を絞り込む' }), { target: { value: '山田' } })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(screen.queryByTestId('crm-server-search-has-more')).toBeNull()
  })

  it('検索語を消すと、手元の全件の一覧に戻る', () => {
    searchState.data = [OLD]
    setup({ truncated: true })
    const box = screen.getByRole('searchbox', { name: '取引先を絞り込む' })
    fireEvent.change(box, { target: { value: '山田' } })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    fireEvent.change(box, { target: { value: '' } })
    expect(screen.getByText('株式会社アルファ')).toBeInTheDocument()
    expect(screen.queryByText('古い山田商店')).toBeNull()
    expect(screen.queryByTestId('crm-server-searching')).toBeNull()
  })

  it('サーバーの結果の行も、手元で直した最新の値で出す', () => {
    searchState.data = [acc({ id: 'a2', name: '古い名前のベータ' })]
    setup({ truncated: true })
    fireEvent.change(screen.getByRole('searchbox', { name: '取引先を絞り込む' }), { target: { value: 'ベータ' } })
    act(() => {
      vi.advanceTimersByTime(600)
    })
    // 手元の a2 は「ベータ商事」
    expect(screen.getByText('ベータ商事')).toBeInTheDocument()
    expect(screen.queryByText('古い名前のベータ')).toBeNull()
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

describe('AccountsClient — CSV で書き出す', () => {
  it('いま出ている行（アーカイブを除いた 2 件）を、件数つきのボタンから書き出す。親取引先の名前も入る', async () => {
    setup({ accounts: [...ACCOUNTS, acc({ id: 'a4', name: '子会社', parent_id: 'a1' })] })
    const button = screen.getByRole('button', { name: 'CSV で書き出す' })
    expect(button).toHaveAttribute('title', expect.stringContaining('3 件'))
    fireEvent.click(button)
    const { fileName, headers, rows, cell } = await exportedCsv()
    expect(fileName).toMatch(/^crm-account-\d{8}-\d{4}\.csv$/)
    expect(rows.map((_, i) => cell(i, 'Name')).sort()).toEqual(['子会社', '株式会社アルファ', 'ベータ商事'].sort())
    const child = rows.findIndex((_, i) => cell(i, 'Name') === '子会社')
    expect(cell(child, 'ParentId')).toBe('a1')
    expect(cell(child, 'Parent.Name')).toBe('株式会社アルファ')
    expect(headers.indexOf('ParentId')).toBeLessThan(headers.indexOf('Parent.Name'))
  })

  it('検索で絞った行だけを書き出す', async () => {
    setup()
    fireEvent.change(screen.getByRole('searchbox', { name: '取引先を絞り込む' }), { target: { value: 'ベータ' } })
    fireEvent.click(screen.getByRole('button', { name: 'CSV で書き出す' }))
    const { rows, cell } = await exportedCsv()
    expect(rows.map((_, i) => cell(i, 'Name'))).toEqual(['ベータ商事'])
  })

  it('0 件のときは押せない', () => {
    setup({ accounts: [] })
    expect(screen.getByRole('button', { name: 'CSV で書き出す' })).toBeDisabled()
  })

  it('見るだけの人でも押せる', () => {
    setup({ canWrite: false })
    expect(screen.getByRole('button', { name: 'CSV で書き出す' })).toBeEnabled()
  })
})

describe('AccountsClient — まとめて変更（選択モード）', () => {
  it('サーバー検索で見つけた行（手元の一覧に無い行）は選べない。手元にある行は選べる', () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const found = acc({ id: 'old1', name: 'ベータ旧店', owner_id: ME })
      searchState.data = [found, ACCOUNTS[1]]
      setup({ truncated: true })
      fireEvent.change(screen.getByRole('searchbox', { name: '取引先を絞り込む' }), { target: { value: 'ベータ' } })
      act(() => {
        vi.advanceTimersByTime(600)
      })
      fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
      fireEvent.click(screen.getByTestId('crm-account-row-old1'))
      fireEvent.click(screen.getByTestId('crm-account-row-a2'))
      const foundRow = screen.getByRole('checkbox', { name: 'ベータ旧店' })
      expect(foundRow).toHaveAttribute('aria-checked', 'false')
      expect(foundRow).toHaveAttribute('aria-disabled', 'true')
      expect(foundRow).toHaveAttribute('title', '検索で見つけた行はまとめて変えられません')
      expect(screen.getByRole('checkbox', { name: 'ベータ商事' })).toHaveAttribute('aria-checked', 'true')
      expect(screen.getByText('1 件選択')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('選択モードの間は右の Inspector を閉じ、抜けたら戻す（まとめて変更と個別の変更が同じ行で重ならないように）', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-account-row-a2'))
    expect(lastInspector()).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    expect(lastInspector()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '選択をやめる' }))
    expect(lastInspector()).not.toBeNull()
  })

  it('編集できない人には「まとめて変更」ボタンが出ない', () => {
    setup({ canWrite: false })
    expect(screen.queryByRole('button', { name: 'まとめて変更' })).toBeNull()
  })

  it('ボタンを押して行を押すと、行が選ばれた状態になる。Inspector は開かない', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    fireEvent.click(screen.getByTestId('crm-account-row-a1'))
    expect(screen.getByRole('checkbox', { name: '株式会社アルファ' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('checkbox', { name: 'ベータ商事' })).toHaveAttribute('aria-checked', 'false')
    expect(lastInspector()).toBeNull()
    // もう一度押すと外れる
    fireEvent.click(screen.getByTestId('crm-account-row-a1'))
    expect(screen.getByRole('checkbox', { name: '株式会社アルファ' })).toHaveAttribute('aria-checked', 'false')
  })

  it('2 行選んで担当をまとめて変えると、updateAccount を 2 行それぞれに呼ぶ', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    fireEvent.click(screen.getByTestId('crm-account-row-a1'))
    fireEvent.click(screen.getByTestId('crm-account-row-a2'))
    expect(screen.getByText('2 件選択')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: ME } })
    await waitFor(() => expect(updateAccount).toHaveBeenCalledTimes(2))
    expect(updateAccount).toHaveBeenCalledWith('a1', { owner_id: ME }, expect.objectContaining({ requireRow: true }))
    expect(updateAccount).toHaveBeenCalledWith('a2', { owner_id: ME }, expect.objectContaining({ requireRow: true }))
  })

  it('「選択をやめる」でバーが消え、行は元の押すと Inspector が開く形に戻る', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    expect(screen.getByRole('region', { name: 'まとめて変更' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '選択をやめる' }))
    expect(screen.queryByRole('region', { name: 'まとめて変更' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: '株式会社アルファ' })).toBeNull()
    fireEvent.click(screen.getByTestId('crm-account-row-a1'))
    expect(lastInspector()).not.toBeNull()
  })
})
