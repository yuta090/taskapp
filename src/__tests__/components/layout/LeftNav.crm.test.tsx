import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { LeftNav } from '@/components/layout/LeftNav'
import { ActiveOrgContext, type ActiveOrgContextValue } from '@/lib/org/ActiveOrgProvider'

/** 左メニューの「営業」: 許可リストの組織で、この space にチェックがある人にだけ出す */

const { mockEnabled, mockMine, mockCrossSpaces } = vi.hoisted(() => ({
  mockEnabled: vi.fn(() => true),
  mockMine: vi.fn(),
  mockCrossSpaces: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  usePathname: () => '/org1/project/space1',
  useParams: () => ({ orgId: 'org1' }),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
}))
vi.mock('@/lib/crm/access', () => ({ isCrmEnabledForOrg: () => mockEnabled() }))
vi.mock('@/lib/hooks/useCrmAccess', () => ({
  useCrmAccessMine: (...a: unknown[]) => mockMine(...a),
  selectMyAccess: (rows: Array<{ space_id: string; can_write: boolean }>, spaceId: string) => {
    const r = rows.find((x) => x.space_id === spaceId)
    return { canRead: !!r, canWrite: !!r?.can_write }
  },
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

function renderNav() {
  const value = {
    activeOrgId: 'org1',
    activeOrgName: 'テスト組織',
    orgs: [{ orgId: 'org1', orgName: 'テスト組織', role: 'owner' }],
    switchOrg: vi.fn(),
  } as unknown as ActiveOrgContextValue
  return render(
    <ActiveOrgContext.Provider value={value}>
      <LeftNav />
    </ActiveOrgContext.Provider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockEnabled.mockReturnValue(true)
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
    expect(link).toHaveAttribute('href', '/org1/project/space1/crm/todos')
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
