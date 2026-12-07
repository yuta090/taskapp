import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, waitFor, act } from '@testing-library/react'
import { ContactsClient } from '@/app/(internal)/[orgId]/project/[spaceId]/crm/contacts/ContactsClient'
import type { CrmAccount, CrmContact } from '@/types/database'
import { parseCsv } from '@/lib/crm/csv'

/**
 * 責任者タブ（一覧 + Inspector）。
 * 列は 名前 → フリガナ → 取引先 → 役職 → 電話 → メール（Portal と同じ並び）、そのあとに 担当・更新。
 * 検索は手元の全件、作成は上の 1 行（姓 + 取引先を選んで Enter）、見るだけの人には作成欄も入力欄も出さない。
 * 取引先の名前を押すと、画面を移らずに Inspector が取引先に替わり、「← 責任者の名前」で戻れる。
 */

const ME = 'u-me'

const mockPerms = vi.fn()
const mockMine = vi.fn()
const mockAccounts = vi.fn()
const mockContacts = vi.fn()
const mockSpaceAccess = vi.fn()
const mockMembers = vi.fn()
const setInspector = vi.fn()
const createContact = vi.fn()
const updateContact = vi.fn()
const deleteContact = vi.fn()
const updateAccount = vi.fn()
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
vi.mock('@/lib/hooks/useCrmContacts', () => ({
  useCrmContacts: (...a: unknown[]) => mockContacts(...a),
  CRM_CONTACTS_MAX_ROWS: 10000,
}))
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

function con(over: Partial<CrmContact> & { id: string; name: string }): CrmContact {
  return {
    space_id: 's1',
    org_id: 'o1',
    sf_id: null,
    custom_fields: {},
    created_by: ME,
    updated_by: ME,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    account_id: null,
    last_name: over.name,
    first_name: null,
    last_name_kana: null,
    first_name_kana: null,
    title: null,
    department: null,
    email: null,
    phone: null,
    mobile_phone: null,
    phone_digits: ' ',
    lead_source: null,
    description: '',
    owner_id: null,
    ...over,
  }
}

const ACCOUNTS: CrmAccount[] = [acc({ id: 'a1', name: '株式会社アルファ' }), acc({ id: 'a2', name: 'ベータ商事' })]
const CONTACTS: CrmContact[] = [
  con({
    id: 'c1',
    name: '田中 太郎',
    last_name: '田中',
    first_name: '太郎',
    last_name_kana: 'タナカ',
    first_name_kana: 'タロウ',
    account_id: 'a1',
    title: '部長',
    phone: '03-1111-2222',
    phone_digits: '0311112222 ',
    email: 'taro@example.com',
    owner_id: 'u-yamada',
  }),
  con({ id: 'c2', name: '佐藤 花子', last_name: '佐藤', first_name: '花子', account_id: 'a2', mobile_phone: '090-3333-4444', phone_digits: ' 09033334444', owner_id: ME }),
  con({ id: 'c3', name: '鈴木', account_id: null, owner_id: null }),
]

function setup(
  opts: { canWrite?: boolean; contacts?: CrmContact[]; accounts?: CrmAccount[]; pending?: boolean; canManage?: boolean; truncated?: boolean } = {}
) {
  const { canWrite = true, contacts = CONTACTS, accounts = ACCOUNTS, pending = false, canManage = false, truncated = false } = opts
  mockPerms.mockReturnValue({ enabledForOrg: true, canManage, meId: ME })
  mockMine.mockReturnValue({ rows: [{ space_id: 's1', can_write: canWrite }], isPending: false, isLoadingError: false })
  mockAccounts.mockReturnValue({
    accounts,
    isPending: false,
    isLoadingError: false,
    error: null,
    truncated: false,
    createAccount: vi.fn(),
    updateAccount,
    archiveAccount: vi.fn(),
    deleteAccount: vi.fn(),
  })
  mockContacts.mockReturnValue({
    contacts,
    isPending: pending,
    isLoadingError: false,
    error: null,
    truncated,
    createContact,
    updateContact,
    deleteContact,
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
  return render(<ContactsClient orgId="o1" spaceId="s1" />)
}

function lastInspector(): React.ReactNode {
  const calls = setInspector.mock.calls
  return calls[calls.length - 1]?.[0] ?? null
}

beforeEach(() => {
  vi.clearAllMocks()
  searchCalls.length = 0
  searchState.data = undefined
  searchState.hasMore = false
  searchParamsRef.current = new URLSearchParams()
  // 作った行は、本物では一覧のキャッシュに入る。ここでは一覧にある行を返して、Inspector が開くことを見る
  createContact.mockImplementation(async () => CONTACTS[2])
  updateContact.mockResolvedValue(undefined)
  deleteContact.mockResolvedValue(undefined)
})

describe('ContactsClient — 一覧', () => {
  it('見出しは 名前 → フリガナ → 取引先 → 役職 → 電話 → メール（Portal と同じ並び）→ 担当 → 更新', () => {
    setup()
    const headers = within(screen.getByTestId('crm-contacts-header'))
      .getAllByText(/./)
      .map((el) => el.textContent)
    expect(headers).toEqual(['名前', 'フリガナ', '取引先', '役職', '電話', 'メール', '担当', '更新'])
  })

  it('行に 名前・フリガナ・取引先・役職・電話・メール・担当・更新日（日本時間）を出す。携帯だけなら携帯を電話欄に', () => {
    setup()
    const row = screen.getByTestId('crm-contact-row-c1')
    const cells = within(row).getAllByText(/./).map((el) => el.textContent)
    expect(cells).toEqual(['田中 太郎', 'タナカ タロウ', '株式会社アルファ', '部長', '03-1111-2222', 'taro@example.com', '山田', '12/01'])
    expect(within(screen.getByTestId('crm-contact-row-c2')).getByText('090-3333-4444')).toBeInTheDocument()
  })

  it('全件を並べ、件数を出す', () => {
    setup()
    expect(screen.getByText('3 件')).toBeInTheDocument()
  })

  it('検索は手元の全件に対して。氏名・フリガナ・取引先名・電話・メールで絞れる', () => {
    setup()
    const box = screen.getByRole('searchbox', { name: '責任者を絞り込む' })
    const idsShown = () => CONTACTS.filter((c) => screen.queryByTestId(`crm-contact-row-${c.id}`)).map((c) => c.id)

    fireEvent.change(box, { target: { value: 'タナカ' }})
    expect(idsShown()).toEqual(['c1'])
    fireEvent.change(box, { target: { value: 'ベータ' } })
    expect(idsShown()).toEqual(['c2'])
    fireEvent.change(box, { target: { value: 'taro@' } })
    expect(idsShown()).toEqual(['c1'])
    fireEvent.change(box, { target: { value: '090-3333' } })
    expect(idsShown()).toEqual(['c2'])
    fireEvent.change(box, { target: { value: '鈴木' } })
    expect(idsShown()).toEqual(['c3'])
  })

  it('担当の絞り込み: 自分・全員・担当者', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '自分' }))
    expect(screen.queryByTestId('crm-contact-row-c1')).toBeNull()
    expect(screen.getByTestId('crm-contact-row-c2')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '全員' }))
    expect(screen.getByTestId('crm-contact-row-c1')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: '担当者を選ぶ' }), { target: { value: 'u-yamada' } })
    expect(screen.getByTestId('crm-contact-row-c1')).toBeInTheDocument()
    expect(screen.queryByTestId('crm-contact-row-c2')).toBeNull()
  })

  it('初めて読み込む間だけ骨組みを出す', () => {
    const { unmount } = setup({ pending: true, contacts: [] })
    expect(screen.getByTestId('crm-contacts-skeleton')).toBeInTheDocument()
    unmount()
    setup()
    expect(screen.queryByTestId('crm-contacts-skeleton')).toBeNull()
  })

  it('1 件も無いときは作り方を案内し、絞り込みで 0 件になったらそう伝える', () => {
    const { unmount } = setup({ contacts: [] })
    expect(screen.getByText(/責任者がまだいません/)).toBeInTheDocument()
    unmount()
    setup()
    fireEvent.change(screen.getByRole('searchbox', { name: '責任者を絞り込む' }), { target: { value: 'ぜんぜん無い' } })
    expect(screen.getByText('条件に合う責任者はありません')).toBeInTheDocument()
  })
})

describe('ContactsClient — 作成（上の 1 行）', () => {
  function fill(lastName: string, accountQuery?: string, accountName?: string) {
    const last = screen.getByRole('textbox', { name: '姓を入力' })
    fireEvent.change(last, { target: { value: lastName } })
    if (accountQuery) {
      const picker = screen.getByRole('combobox', { name: '取引先を選ぶ' })
      fireEvent.focus(picker)
      fireEvent.change(picker, { target: { value: accountQuery } })
      fireEvent.mouseDown(screen.getByRole('option', { name: accountName }))
    }
    return last
  }

  it('姓を打って取引先を選び、Enter で作る。担当は自分。入力欄は空に戻り、Inspector が開く', async () => {
    setup()
    const last = fill('  山本  ', 'アルファ', '株式会社アルファ')
    await act(async () => {
      fireEvent.keyDown(last, { key: 'Enter' })
    })
    expect(createContact).toHaveBeenCalledWith({ last_name: '山本', account_id: 'a1', owner_id: ME })
    expect(last).toHaveValue('')
    await waitFor(() => expect(lastInspector()).not.toBeNull())
  })

  it('取引先を選んだあと、取引先の欄で Enter を押しても作れる', async () => {
    setup()
    fill('山本', 'ベータ', 'ベータ商事')
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('combobox', { name: '取引先を選ぶ' }), { key: 'Enter' })
    })
    expect(createContact).toHaveBeenCalledWith({ last_name: '山本', account_id: 'a2', owner_id: ME })
  })

  it('取引先が未選択の Enter では作らず、取引先の欄へ進める', () => {
    setup()
    const last = fill('山本')
    fireEvent.keyDown(last, { key: 'Enter' })
    expect(createContact).not.toHaveBeenCalled()
    expect(screen.getByRole('combobox', { name: '取引先を選ぶ' })).toHaveFocus()
    expect(screen.getByText('取引先を選んでください')).toBeInTheDocument()
  })

  it('姓が空のまま Enter では作らない', () => {
    setup()
    fireEvent.keyDown(screen.getByRole('textbox', { name: '姓を入力' }), { key: 'Enter' })
    expect(createContact).not.toHaveBeenCalled()
  })

  it('日本語の変換を確定する Enter では作らない', () => {
    setup()
    const last = fill('やまもと', 'アルファ', '株式会社アルファ')
    fireEvent.keyDown(last, { key: 'Enter', isComposing: true })
    expect(createContact).not.toHaveBeenCalled()
  })

  it('作成に失敗したら、入力した姓と取引先を戻す', async () => {
    createContact.mockRejectedValueOnce(new Error('boom'))
    setup()
    const last = fill('失敗', 'アルファ', '株式会社アルファ')
    await act(async () => {
      fireEvent.keyDown(last, { key: 'Enter' })
    })
    await waitFor(() => expect(last).toHaveValue('失敗'))
    expect(screen.getByRole('combobox', { name: '取引先を選ぶ' })).toHaveValue('株式会社アルファ')
  })

  it('取引先がまだ 1 件も無いときは、先に取引先を作るよう案内する', () => {
    setup({ accounts: [] })
    expect(screen.getByText(/先に「取引先」タブで取引先を作ってください/)).toBeInTheDocument()
  })
})

describe('ContactsClient — 見るだけの人', () => {
  it('作成欄を出さない。案内も出さない', () => {
    const { unmount } = setup({ canWrite: false })
    expect(screen.queryByRole('textbox', { name: '姓を入力' })).toBeNull()
    expect(screen.getByTestId('crm-contact-row-c1')).toBeInTheDocument()
    unmount()
    setup({ canWrite: false, contacts: [] })
    expect(screen.queryByText(/上の欄に姓を入れて/)).toBeNull()
  })

  it('行を押すと Inspector に出るが、入力欄は無い', () => {
    setup({ canWrite: false })
    fireEvent.click(screen.getByTestId('crm-contact-row-c1'))
    render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-contact-inspector')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
  })
})

describe('ContactsClient — Inspector', () => {
  it('行を押すと、右の Inspector にその責任者が出る（編集できる人は入力欄つき）', () => {
    setup()
    expect(lastInspector()).toBeNull()
    fireEvent.click(screen.getByTestId('crm-contact-row-c2'))
    render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('姓')).toHaveValue('佐藤')
  })

  it('Inspector で直すと updateContact を呼ぶ', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-contact-row-c2'))
    render(<>{lastInspector()}</>)
    const title = screen.getByLabelText('役職')
    fireEvent.change(title, { target: { value: '課長' } })
    fireEvent.blur(title)
    expect(updateContact).toHaveBeenCalledWith('c2', { title: '課長' })
  })

  it('編集できる人は消せる（付ける権限は要らない）。消したら Inspector を閉じる', async () => {
    setup({ canManage: false })
    fireEvent.click(screen.getByTestId('crm-contact-row-c2'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '削除する' }))
    })
    expect(deleteContact).toHaveBeenCalledWith('c2')
    await waitFor(() => expect(lastInspector()).toBeNull())
  })

  it('閉じるを押すと Inspector を閉じる', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-contact-row-c2'))
    render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }))
    expect(lastInspector()).toBeNull()
  })

  it('画面を離れるとき、Inspector を空にする', () => {
    const { unmount } = setup()
    unmount()
    expect(lastInspector()).toBeNull()
  })

  it('URL の ?contact= で開いた行を Inspector に出す', () => {
    searchParamsRef.current = new URLSearchParams('contact=c1')
    setup()
    render(<>{lastInspector()}</>)
    expect(screen.getByLabelText('姓')).toHaveValue('田中')
  })
})

describe('ContactsClient — 取引先との行き来', () => {
  it('取引先の名前を押すと、画面を移らず Inspector が取引先に替わり、先頭の「← 田中 太郎」で戻れる', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-contact-row-c1'))
    const contactView = render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '株式会社アルファ' }))
    contactView.unmount()

    // 取引先の Inspector に替わる（責任者の節に、この取引先の責任者が出る）
    const accountView = render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-account-inspector')).toBeInTheDocument()
    expect(screen.getByLabelText('取引先名')).toHaveValue('株式会社アルファ')
    expect(screen.getByText('責任者 (1)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '← 田中 太郎' }))
    accountView.unmount()

    render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-contact-inspector')).toBeInTheDocument()
    expect(screen.getByLabelText('姓')).toHaveValue('田中')
  })

  it('取引先の Inspector の責任者の行から同じ責任者へ行くと、積まずに戻る（往復で「←」が増えない）', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-contact-row-c1'))
    let view = render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '株式会社アルファ' }))
    view.unmount()
    view = render(<>{lastInspector()}</>)
    // 一覧の行（同じ名前の button）ではなく、Inspector の責任者の節の行を押す
    fireEvent.click(within(screen.getByRole('region', { name: '責任者' })).getByRole('button', { name: /^田中 太郎/ }))
    view.unmount()
    render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-contact-inspector')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^←/ })).toBeNull()
  })

  it('別の行を選ぶと、戻り先は捨てる', () => {
    setup()
    fireEvent.click(screen.getByTestId('crm-contact-row-c1'))
    const view = render(<>{lastInspector()}</>)
    fireEvent.click(screen.getByRole('button', { name: '株式会社アルファ' }))
    view.unmount()
    fireEvent.click(screen.getByTestId('crm-contact-row-c2'))
    render(<>{lastInspector()}</>)
    expect(screen.getByTestId('crm-contact-inspector')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^←/ })).toBeNull()
  })
})

describe('ContactsClient — 上限を超えた space のサーバー検索', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const lastSearch = () => searchCalls[searchCalls.length - 1]
  const OLD = con({ id: 'old1', name: '古川 一郎', last_name: '古川', first_name: '一郎', owner_id: ME })
  const type = (value: string) =>
    fireEvent.change(screen.getByRole('searchbox', { name: '責任者を絞り込む' }), { target: { value } })

  it('上限内の space では、検索してもサーバーに問い合わせない（手元で絞る）', () => {
    setup({ truncated: false })
    type('佐藤')
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(searchCalls.every((c) => !c.enabled)).toBe(true)
    expect(screen.getByText('佐藤 花子')).toBeInTheDocument()
    expect(screen.queryByTestId('crm-server-searching')).toBeNull()
  })

  it('上限を超えた space で 2 文字以上を打つと、待ってからサーバーに問い合わせ、結果を出す', () => {
    searchState.data = [OLD]
    setup({ truncated: true })
    type('古川')
    expect(lastSearch().enabled).toBe(false)

    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(lastSearch()).toMatchObject({ kind: 'contacts', query: '古川', enabled: true })
    expect(screen.getByText('古川 一郎')).toBeInTheDocument()
    expect(screen.queryByText('田中 太郎')).toBeNull()
  })

  it('取引先名が当たった取引先の id も添えて問い合わせる（手元の検索が取引先名にも当たるため）', () => {
    searchState.data = []
    setup({ truncated: true })
    type('アルファ')
    act(() => {
      vi.advanceTimersByTime(600)
    })
    expect(lastSearch().accountIds).toEqual(['a1'])
  })

  it('200 件を超えるときは検索語を足すよう伝える', () => {
    searchState.data = [OLD]
    searchState.hasMore = true
    setup({ truncated: true })
    type('古川')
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

describe('ContactsClient — CSV で書き出す', () => {
  it('いま出ている行の全件を書き出す。取引先は uuid と名前の両方が入る', async () => {
    setup()
    const button = screen.getByRole('button', { name: 'CSV で書き出す' })
    expect(button).toHaveAttribute('title', expect.stringContaining('3 件'))
    fireEvent.click(button)
    const { fileName, headers, rows, cell } = await exportedCsv()
    expect(fileName).toMatch(/^crm-contact-\d{8}-\d{4}\.csv$/)
    expect(rows).toHaveLength(3)
    const taro = rows.findIndex((_, i) => cell(i, 'LastName') === '田中')
    expect(cell(taro, 'AccountId')).toBe('a1')
    expect(cell(taro, 'Account.Name')).toBe('株式会社アルファ')
    expect(cell(taro, 'Email')).toBe('taro@example.com')
    expect(headers.indexOf('AccountId')).toBeLessThan(headers.indexOf('Account.Name'))
  })

  it('検索で絞った行だけを書き出す', async () => {
    setup()
    fireEvent.change(screen.getByRole('searchbox', { name: '責任者を絞り込む' }), { target: { value: '佐藤' } })
    fireEvent.click(screen.getByRole('button', { name: 'CSV で書き出す' }))
    expect((await exportedCsv()).rows).toHaveLength(1)
  })

  it('0 件のときは押せない。見るだけの人は押せる', () => {
    setup({ contacts: [] })
    expect(screen.getByRole('button', { name: 'CSV で書き出す' })).toBeDisabled()
  })

  it('見るだけの人でも押せる', () => {
    setup({ canWrite: false })
    expect(screen.getByRole('button', { name: 'CSV で書き出す' })).toBeEnabled()
  })
})

describe('ContactsClient — まとめて変更（選択モード）', () => {
  it('サーバー検索で見つけた行（手元の一覧に無い行）は選べない。手元にある行は選べる', () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      searchState.data = [con({ id: 'old1', name: '田中 旧', last_name: '田中', first_name: '旧', owner_id: ME }), CONTACTS[0]]
      setup({ truncated: true })
      fireEvent.change(screen.getByRole('searchbox', { name: '責任者を絞り込む' }), { target: { value: '田中' } })
      act(() => {
        vi.advanceTimersByTime(600)
      })
      fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
      fireEvent.click(screen.getByTestId('crm-contact-row-old1'))
      fireEvent.click(screen.getByTestId('crm-contact-row-c1'))
      const foundRow = screen.getByRole('checkbox', { name: '田中 旧' })
      expect(foundRow).toHaveAttribute('aria-checked', 'false')
      expect(foundRow).toHaveAttribute('aria-disabled', 'true')
      expect(foundRow).toHaveAttribute('title', '検索で見つけた行はまとめて変えられません')
      expect(screen.getByRole('checkbox', { name: '田中 太郎' })).toHaveAttribute('aria-checked', 'true')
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
    fireEvent.click(screen.getByTestId('crm-contact-row-c1'))
    expect(screen.getByRole('checkbox', { name: '田中 太郎' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('checkbox', { name: '佐藤 花子' })).toHaveAttribute('aria-checked', 'false')
    expect(lastInspector()).toBeNull()
    // もう一度押すと外れる
    fireEvent.click(screen.getByTestId('crm-contact-row-c1'))
    expect(screen.getByRole('checkbox', { name: '田中 太郎' })).toHaveAttribute('aria-checked', 'false')
  })

  it('2 行選んで担当をまとめて変えると、updateContact を 2 行それぞれに呼ぶ', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    fireEvent.click(screen.getByTestId('crm-contact-row-c1'))
    fireEvent.click(screen.getByTestId('crm-contact-row-c2'))
    expect(screen.getByText('2 件選択')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: ME } })
    await waitFor(() => expect(updateContact).toHaveBeenCalledTimes(2))
    expect(updateContact).toHaveBeenCalledWith('c1', { owner_id: ME }, expect.objectContaining({ requireRow: true }))
    expect(updateContact).toHaveBeenCalledWith('c2', { owner_id: ME }, expect.objectContaining({ requireRow: true }))
  })

  it('「選択をやめる」でバーが消え、行は元の押すと Inspector が開く形に戻る', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: 'まとめて変更' }))
    expect(screen.getByRole('region', { name: 'まとめて変更' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '選択をやめる' }))
    expect(screen.queryByRole('region', { name: 'まとめて変更' })).toBeNull()
    expect(screen.queryByRole('checkbox', { name: '田中 太郎' })).toBeNull()
    fireEvent.click(screen.getByTestId('crm-contact-row-c1'))
    expect(lastInspector()).not.toBeNull()
  })
})
