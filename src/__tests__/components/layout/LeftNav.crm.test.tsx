import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { LeftNav } from '@/components/layout/LeftNav'
import { ActiveOrgContext, type ActiveOrgContextValue } from '@/lib/org/ActiveOrgProvider'

/** 左メニューの「営業」: 許可リストの組織で、この space にチェックがある人にだけ出す */

const { mockEnabled, mockMine, mockCrossSpaces, mockProjectLinks, mockSettled, mockRefetch, mockAdvance, lastMine } = vi.hoisted(() => ({
  mockEnabled: vi.fn(() => true),
  mockMine: vi.fn(),
  mockCrossSpaces: vi.fn(),
  mockProjectLinks: vi.fn(),
  mockSettled: vi.fn(),
  mockRefetch: vi.fn(),
  mockAdvance: vi.fn(),
  // 直近に返した権限の行（確認できた取得の結果 data が未指定のときの既定に使う）
  lastMine: { rows: [] as unknown[] },
}))

vi.mock('next/navigation', () => ({
  usePathname: () => '/org1/project/space1',
  useParams: () => ({ orgId: 'org1' }),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
}))
vi.mock('@/lib/crm/access', () => ({ isCrmEnabledForOrg: () => mockEnabled() }))
vi.mock('@/lib/hooks/useCrmAccess', () => ({
  useCrmAccessMine: (...a: unknown[]) => {
    const value = mockMine(...a)
    lastMine.rows = value?.rows ?? []
    return { refetch: mockRefetch, ...value }
  },
  selectMyAccess: (rows: Array<{ space_id: string; can_write: boolean }>, spaceId: string) => {
    const r = rows.find((x) => x.space_id === spaceId)
    return { canRead: !!r, canWrite: !!r?.can_write }
  },
}))
// 権限の確認の流れ（きっかけ・取得の結果）は LeftNav.crm-access-confirm.test.tsx で実際の QueryClient を使って確かめる。
// ここでは「確認できたか」だけを差し替える（epoch は 0 固定。取得が epoch より後に成功したかを mockSettled で返す）
vi.mock('@/lib/hooks/useFetchEpoch', () => ({
  useFetchEpoch: () => ({ epoch: 0, advance: mockAdvance }),
  // data を指定しない成功は、直近に返した権限の行を、確認できた取得の結果とみなす
  useSettledFetch: () => {
    const settled = mockSettled()
    return settled && settled.data === undefined ? { ...settled, data: lastMine.rows } : settled
  },
}))
vi.mock('@/lib/hooks/useCrmAccountProjects', () => ({
  useCrmAccountProjectsByProject: (...a: unknown[]) => mockProjectLinks(...a),
}))
vi.mock('@/lib/hooks/useCrmCrossSpaces', () => ({
  useCrmCrossSpaces: (...a: unknown[]) => mockCrossSpaces(...a),
}))
vi.mock('@/lib/hooks/useUnreadNotificationCount', () => ({
  useUnreadNotificationCount: () => ({ count: 0, pendingCount: 0, loading: false, error: null, refresh: vi.fn() }),
}))
vi.mock('@/lib/hooks/useHydrated', () => ({ useHydrated: () => true }))
vi.mock('@/lib/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: null, loading: false, error: null }) }))
vi.mock('@/lib/auth/signOutClient', () => ({ signOutAndLeave: vi.fn() }))
vi.mock('@/lib/hooks/useUserSpaces', () => ({
  useUserSpaces: () => ({
    spaces: [
      { id: 'space1', name: 'タイヨーDX販売', orgId: 'org1', orgName: 'テスト組織', role: 'admin', archivedAt: null, groupId: null, sortOrder: 0 },
    ],
  }),
}))
vi.mock('@/lib/hooks/useSpaceGroups', () => ({
  useSpaceGroups: () => ({
    groups: [],
    createGroup: vi.fn(),
    renameGroup: vi.fn(),
    deleteGroup: vi.fn(),
    reorderGroups: vi.fn(),
    moveSpaceToGroup: vi.fn(),
  }),
}))
vi.mock('@/components/onboarding/InternalOnboardingWalkthrough', () => ({
  resetInternalOnboarding: vi.fn(() => Promise.resolve()),
}))
vi.mock('@/components/onboarding/SetupChecklist', () => ({ resetSetupChecklist: vi.fn(() => Promise.resolve()) }))

const queryClient = new QueryClient()

function renderNav() {
  const value = {
    activeOrgId: 'org1',
    activeOrgName: 'テスト組織',
    orgs: [{ orgId: 'org1', orgName: 'テスト組織', role: 'owner' }],
    switchOrg: vi.fn(),
  } as unknown as ActiveOrgContextValue
  return render(
    <QueryClientProvider client={queryClient}>
      <ActiveOrgContext.Provider value={value}>
        <LeftNav />
      </ActiveOrgContext.Provider>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  // 既定: 開いたあとに始まった権限の確認が成功している
  mockSettled.mockReturnValue({ start: 1, ok: true, data: undefined })
  mockEnabled.mockReturnValue(true)
  mockProjectLinks.mockReturnValue({ rows: [], isPending: false, isLoadingError: false })
  mockMine.mockReturnValue({ rows: [{ space_id: 'space1', can_write: false }], isPending: false, isLoadingError: false })
  // 既定: チェックのある space はすべて、この組織のアーカイブしていない space
  mockCrossSpaces.mockImplementation((_orgId: string, ids: string[]) => ({
    info: new Map(ids.map((id) => [id, { name: id, ok: true }])),
    isLoadingError: false,
    retry: vi.fn(),
  }))
})

describe('LeftNav — 「営業」の入口', () => {
  it('許可リストの組織で、チェックがあれば出る（営業の画面へのリンク）', () => {
    renderNav()
    const link = screen.getByRole('link', { name: /営業/ })
    expect(link).toHaveAttribute('href', '/org1/project/space1/crm/dashboard')
  })

  it('チェックが無ければ出ない', () => {
    mockMine.mockReturnValue({ rows: [], isPending: false, isLoadingError: false })
    renderNav()
    expect(screen.queryByRole('link', { name: /営業/ })).toBeNull()
  })

  it('別の space のチェックだけなら出ない', () => {
    mockMine.mockReturnValue({ rows: [{ space_id: 'other', can_write: true }], isPending: false, isLoadingError: false })
    renderNav()
    expect(screen.queryByRole('link', { name: /営業/ })).toBeNull()
  })

  it('許可リストにない組織では出ず、チェックも取りに行かない', () => {
    mockEnabled.mockReturnValue(false)
    renderNav()
    expect(screen.queryByRole('link', { name: /営業/ })).toBeNull()
    expect(mockMine).not.toHaveBeenCalled()
  })
})

describe('LeftNav — 「顧客（横断）」の入口（事務所の節）', () => {
  const two = [
    { space_id: 'space1', can_write: false },
    { space_id: 'space2', can_write: true },
  ]

  it('許可リストの組織で、チェックのある space が 2 つ以上あれば出る（/<orgId>/crm/accounts）', () => {
    mockMine.mockReturnValue({ rows: two, isPending: false, isLoadingError: false })
    renderNav()
    expect(screen.getByRole('link', { name: /顧客（横断）/ })).toHaveAttribute('href', '/org1/crm/accounts')
  })

  it('チェックが 1 space だけなら出ない', () => {
    renderNav()
    expect(screen.queryByRole('link', { name: /顧客（横断）/ })).toBeNull()
  })

  it('チェックが無ければ出ない', () => {
    mockMine.mockReturnValue({ rows: [], isPending: false, isLoadingError: false })
    renderNav()
    expect(screen.queryByRole('link', { name: /顧客（横断）/ })).toBeNull()
  })

  it('読み込み中は出さない', () => {
    mockMine.mockReturnValue({ rows: [], isPending: true, isLoadingError: false })
    renderNav()
    expect(screen.queryByRole('link', { name: /顧客（横断）/ })).toBeNull()
  })

  it('許可リストにない組織では出ない', () => {
    mockEnabled.mockReturnValue(false)
    mockMine.mockReturnValue({ rows: two, isPending: false, isLoadingError: false })
    renderNav()
    expect(screen.queryByRole('link', { name: /顧客（横断）/ })).toBeNull()
    expect(mockMine).not.toHaveBeenCalled()
  })

  it('チェックが 2 つあっても、アーカイブ済み・別の組織の space を除いて 1 つ以下なら出ない（画面と同じ対象）', () => {
    mockMine.mockReturnValue({ rows: two, isPending: false, isLoadingError: false })
    mockCrossSpaces.mockReturnValue({
      info: new Map([
        ['space1', { name: 'A', ok: true }],
        ['space2', { name: 'B', ok: false }],
      ]),
      isLoadingError: false,
      retry: vi.fn(),
    })
    renderNav()
    expect(screen.queryByRole('link', { name: /顧客（横断）/ })).toBeNull()
  })

  it('space の名前（対象かどうか）が読み込み中は出さない', () => {
    mockMine.mockReturnValue({ rows: two, isPending: false, isLoadingError: false })
    mockCrossSpaces.mockReturnValue({ info: null, isLoadingError: false, retry: vi.fn() })
    renderNav()
    expect(screen.queryByRole('link', { name: /顧客（横断）/ })).toBeNull()
  })

  it('チェックが 2 つ未満のときは space の名前を取りに行かない（enabled=false）', () => {
    renderNav()
    const calls = mockCrossSpaces.mock.calls
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((c) => c[2] === false)).toBe(true)
  })
})

describe('LeftNav — プロジェクトの下の「取引先: 〇〇」', () => {
  // 営業 sales1 のチェックがある人（対応表の行は、営業の space の分だけ出す）
  beforeEach(() => {
    mockMine.mockReturnValue({
      rows: [
        { space_id: 'space1', can_write: false },
        { space_id: 'sales1', can_write: false },
      ],
      isPending: false,
      isLoadingError: false,
    })
  })

  const link = (over: Partial<{ id: string; spaceId: string; accountId: string; projectSpaceId: string; accountName: string }> = {}) => ({
    id: 'l1',
    spaceId: 'sales1',
    accountId: 'acc1',
    projectSpaceId: 'space1',
    accountName: '株式会社A',
    ...over,
  })

  it('このプロジェクトに結んだ取引先があれば出る。営業の space の取引先の一覧で、その取引先の Inspector を開くリンク', () => {
    mockProjectLinks.mockReturnValue({ rows: [link()], isPending: false, isLoadingError: false })
    renderNav()
    expect(screen.getByRole('link', { name: /取引先: 株式会社A/ })).toHaveAttribute(
      'href',
      '/org1/project/sales1/crm/accounts?account=acc1'
    )
  })

  it('結びつきが無ければ出ない（営業を読めない人は RLS で 0 件）', () => {
    renderNav()
    expect(screen.queryByRole('link', { name: /取引先:/ })).toBeNull()
  })

  it('別のプロジェクトに結んだ取引先は出ない', () => {
    mockProjectLinks.mockReturnValue({ rows: [link({ projectSpaceId: 'other' })], isPending: false, isLoadingError: false })
    renderNav()
    expect(screen.queryByRole('link', { name: /取引先:/ })).toBeNull()
  })

  it('取引先が複数なら、結んだ順にすべて出る', () => {
    mockProjectLinks.mockReturnValue({
      rows: [link(), link({ id: 'l2', accountId: 'acc2', accountName: 'ベータ商事' })],
      isPending: false,
      isLoadingError: false,
    })
    renderNav()
    expect(screen.getAllByRole('link', { name: /取引先:/ }).map((a) => a.textContent)).toEqual([
      '取引先: 株式会社A',
      '取引先: ベータ商事',
    ])
  })

  it('同じセッションで営業 A のチェックだけ外れたら、A の取引先名とリンクを出さない（B は残る。対応表の取り直しが失敗してもメモリの古い行を出さない）', () => {
    mockMine.mockReturnValue({ rows: [{ space_id: 'salesB', can_write: false }], isPending: false, isLoadingError: false })
    mockProjectLinks.mockReturnValue({
      rows: [
        link({ id: 'l1', spaceId: 'salesA', accountId: 'accA', accountName: '株式会社A' }),
        link({ id: 'l2', spaceId: 'salesB', accountId: 'accB', accountName: 'ベータ商事' }),
      ],
      isPending: false,
      isLoadingError: true,
    })
    renderNav()
    expect(screen.queryByText(/株式会社A/)).toBeNull()
    expect(document.querySelector('a[href*="salesA"]')).toBeNull()
    expect(screen.getByRole('link', { name: /取引先: ベータ商事/ })).toHaveAttribute(
      'href',
      '/org1/project/salesB/crm/accounts?account=accB'
    )
  })

  it('チェックの再取得が失敗したら（前回の rows が残っていても）、対応表の行を伏せる。再び取れたら出る', () => {
    // 取り直しの失敗は isLoadingError にならず、前回の rows を持ったまま isError になる
    mockMine.mockReturnValue({
      rows: [{ space_id: 'space1', can_write: false }, { space_id: 'sales1', can_write: false }],
      isPending: false,
      isLoadingError: false,
      isError: true,
    })
    mockProjectLinks.mockReturnValue({ rows: [link()], isPending: false, isLoadingError: false })
    const view = renderNav()
    expect(screen.queryByRole('link', { name: /取引先:/ })).toBeNull()
    view.unmount()

    mockMine.mockReturnValue({
      rows: [{ space_id: 'space1', can_write: false }, { space_id: 'sales1', can_write: false }],
      isPending: false,
      isLoadingError: false,
      isError: false,
    })
    renderNav()
    expect(screen.getByRole('link', { name: /取引先: 株式会社A/ })).toBeInTheDocument()
  })

  it('チェックは取り直せたが、対応表の取り直しだけが失敗したとき（メモリの古い行が残る）、失効した営業 A の行は出さず B は残す', () => {
    mockMine.mockReturnValue({
      rows: [{ space_id: 'salesB', can_write: false }],
      isPending: false,
      isLoadingError: false,
      isError: false,
    })
    mockProjectLinks.mockReturnValue({
      rows: [
        link({ id: 'l1', spaceId: 'salesA', accountId: 'accA', accountName: '株式会社A' }),
        link({ id: 'l2', spaceId: 'salesB', accountId: 'accB', accountName: 'ベータ商事' }),
      ],
      isPending: false,
      isLoadingError: false,
      isError: true,
    })
    renderNav()
    expect(screen.queryByText(/株式会社A/)).toBeNull()
    expect(screen.getByRole('link', { name: /取引先: ベータ商事/ })).toBeInTheDocument()
  })

  it('きっかけ（epoch）以降に始まった確認が成功するまでは、前回の権限と対応表が残っていても出さない。成功したら出る', () => {
    const rows = [{ space_id: 'space1', can_write: false }, { space_id: 'sales1', can_write: false }]
    mockProjectLinks.mockReturnValue({ rows: [link()], isPending: false, isLoadingError: false })
    mockMine.mockReturnValue({ rows, isPending: false, isLoadingError: false, isError: false })

    // まだ確認が終わっていない・オフラインで止まっている（取得の結果が無い）
    mockSettled.mockReturnValue(undefined)
    const pending = renderNav()
    expect(screen.queryByRole('link', { name: /取引先:/ })).toBeNull()
    pending.unmount()

    // きっかけより前に始まった取得が成功しただけ（epoch 0 に対して start 0）
    mockSettled.mockReturnValue({ start: 0, ok: true, data: undefined })
    const old = renderNav()
    expect(screen.queryByRole('link', { name: /取引先:/ })).toBeNull()
    old.unmount()

    // きっかけより後に始まった取得が失敗した
    mockSettled.mockReturnValue({ start: 1, ok: false, data: undefined })
    const failed = renderNav()
    expect(screen.queryByRole('link', { name: /取引先:/ })).toBeNull()
    failed.unmount()

    // きっかけより後に始まった取得が成功した
    mockSettled.mockReturnValue({ start: 1, ok: true, data: undefined })
    renderNav()
    expect(screen.getByRole('link', { name: /取引先: 株式会社A/ })).toBeInTheDocument()
  })

  it('権限は、きっかけ（epoch）より後に始まった取得で取り直す（自分で取り直す設定で読む）', () => {
    renderNav()
    expect(mockMine).toHaveBeenCalledWith('org1', expect.objectContaining({ refreshOnOpen: true, fetchOnMountByCaller: true }))
  })

  it('チェックの取得が済んでいない・失敗している間は、対応表の行を出さない', () => {
    mockMine.mockReturnValue({ rows: [], isPending: false, isLoadingError: true })
    mockProjectLinks.mockReturnValue({ rows: [link()], isPending: false, isLoadingError: false })
    renderNav()
    expect(screen.queryByRole('link', { name: /取引先:/ })).toBeNull()
  })

  it('許可リストにない組織では出ず、結びつきも取りに行かない', () => {
    mockEnabled.mockReturnValue(false)
    mockProjectLinks.mockReturnValue({ rows: [link()], isPending: false, isLoadingError: false })
    renderNav()
    expect(screen.queryByRole('link', { name: /取引先:/ })).toBeNull()
    expect(mockProjectLinks).not.toHaveBeenCalled()
  })

  it('展開しているプロジェクトだけを読む（組織の id とプロジェクトの id を渡す）', () => {
    renderNav()
    expect(mockProjectLinks).toHaveBeenCalledWith('org1', 'space1', { enabled: true, confirmAfter: 0 })
  })

  it('営業のチェックが 1 つも無い人は、結びつきを取りに行かない（enabled=false）', () => {
    mockMine.mockReturnValue({ rows: [], isPending: false, isLoadingError: false })
    renderNav()
    expect(mockProjectLinks.mock.calls.length).toBeGreaterThan(0)
    expect(mockProjectLinks.mock.calls.every((c) => c[2]?.enabled === false)).toBe(true)
  })

  it('営業のチェックの読み込み中も、結びつきを取りに行かない（enabled=false）', () => {
    mockMine.mockReturnValue({ rows: [], isPending: true, isLoadingError: false })
    renderNav()
    expect(mockProjectLinks.mock.calls.every((c) => c[2]?.enabled === false)).toBe(true)
  })
})
