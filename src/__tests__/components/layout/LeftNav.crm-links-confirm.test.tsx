import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { LeftNav } from '@/components/layout/LeftNav'
import { ActiveOrgContext, type ActiveOrgContextValue } from '@/lib/org/ActiveOrgProvider'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { makeSupabaseMock } from '../../lib/hooks/crmSupabaseMock'

/**
 * 左メニューのプロジェクトの下の「取引先: 〇〇」。実際の QueryClient で、対応表（crm_account_projects）の確認の流れを検証する。
 * チェック（crm_space_access）の行が残っていても、サーバーで読めると確かめた行（きっかけ以降に始まって成功した取得の結果）だけを出す
 */

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('next/navigation', () => ({
  usePathname: () => '/org1/project/space1',
  useParams: () => ({ orgId: 'org1' }),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => mocks.client }))
vi.mock('@/lib/supabase/cached-auth', () => ({ getCachedUser: async () => ({ user: { id: 'user-me' }, error: null }) }))
vi.mock('@/lib/crm/access', () => ({ isCrmEnabledForOrg: () => true }))
vi.mock('@/lib/hooks/useCrmCrossSpaces', () => ({
  useCrmCrossSpaces: () => ({ info: new Map(), isLoadingError: false, retry: vi.fn() }),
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

interface LinkRaw {
  id: string
  created_at: string
  space_id: string
  account_id: string
  project_space_id: string
  crm_accounts: { name: string }
}
interface Gate {
  rows: LinkRaw[]
  release: () => void
}

const rawLink: LinkRaw = {
  id: 'l1',
  created_at: '2026-01-01T00:00:00+00:00',
  space_id: 'sales1',
  account_id: 'acc1',
  project_space_id: 'space1',
  crm_accounts: { name: '株式会社A' },
}
const cachedLink = { id: 'l1', spaceId: 'sales1', accountId: 'acc1', projectSpaceId: 'space1', accountName: '株式会社A' }

/** 対応表の取得 1 回ごとに 1 つ。DB を読んだ時点の中身（rows）を持ち、release するまで返事を止める */
let linkGates: Gate[] = []
let linksInDb: LinkRaw[] = []
/** true の間は、対応表の取得を止めずにすぐ返す */
let autoReleaseLinks = false
/** true の間は、対応表の取得が失敗する */
let failLinks = false

function setupDb() {
  const mock = makeSupabaseMock((call) => {
    // チェック（crm_space_access）は常に「自分は space1・sales1 のチェックあり」。役割が変わってもチェックの行は残る想定
    if (call.table === 'crm_space_access') {
      return { data: [{ space_id: 'space1', can_write: false }, { space_id: 'sales1', can_write: false }], error: null }
    }
    if (call.table !== 'crm_account_projects') return { data: [], error: null }
    if (failLinks) return { data: null, error: new Error('boom') }
    const rows = linksInDb.map((r) => ({ ...r }))
    if (autoReleaseLinks) return { data: rows, error: null }
    return new Promise((resolve) => {
      linkGates.push({ rows, release: () => resolve({ data: rows, error: null }) })
    })
  })
  mocks.client = mock.client
  return mock
}

function renderNav(qc: QueryClient) {
  const value = {
    activeOrgId: 'org1',
    activeOrgName: 'テスト組織',
    orgs: [{ orgId: 'org1', orgName: 'テスト組織', role: 'owner' }],
    switchOrg: vi.fn(),
  } as unknown as ActiveOrgContextValue
  return render(
    <QueryClientProvider client={qc}>
      <ActiveOrgContext.Provider value={value}>
        <LeftNav />
      </ActiveOrgContext.Provider>
    </QueryClientProvider>
  )
}

const queryRows = () => screen.queryByRole('link', { name: /取引先: 株式会社A/ })
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const releaseLinks = async (index: number) => {
  await act(async () => {
    linkGates[index].release()
    await new Promise((r) => setTimeout(r, 0))
  })
}
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

beforeEach(() => {
  onlineManager.setOnline(true)
  linkGates = []
  linksInDb = [rawLink]
  autoReleaseLinks = false
  failLinks = false
  setupDb()
})

describe('LeftNav — 取引先の行は、きっかけ以降にサーバーで読めた対応表の行だけ出す', () => {
  it('チェックの行が残ったまま、対応表の再取得が 0 行（役割が client に変わった）になると、キャッシュの行が消える', async () => {
    const qc = newClient()
    autoReleaseLinks = true
    renderNav(qc)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())

    // 営業 space での役割が client に変わる。チェックの行は残るが、対応表は RLS で 0 行になる
    linksInDb = []
    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(queryRows()).toBeNull())
    await settle()
    expect(queryRows()).toBeNull()
  })

  it('開いた直後は、前回のキャッシュの行を出さない。きっかけ以降の対応表の取得が成功したら出る', async () => {
    const qc = newClient()
    // 前回のセッションのキャッシュ（役割が変わる前に取れた行）が残っている
    qc.setQueryData(crmQueryKeys.accountProjectsByProject('org1', 'space1'), [cachedLink])
    renderNav(qc)
    await settle()
    expect(linkGates.length).toBeGreaterThan(0)
    expect(queryRows()).toBeNull()

    await releaseLinks(linkGates.length - 1)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
  })

  it('focus で対応表を取り直し、成功するまで前回の行を伏せる。取り直しが 0 行なら戻らない', async () => {
    const qc = newClient()
    autoReleaseLinks = true
    renderNav(qc)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
    const before = linkGates.length
    autoReleaseLinks = false
    linksInDb = []

    act(() => { window.dispatchEvent(new Event('focus')) })
    await settle()
    expect(linkGates.length).toBe(before + 1)
    expect(queryRows()).toBeNull()

    await releaseLinks(before)
    await settle()
    expect(queryRows()).toBeNull()
  })

  it('focus などのきっかけなしに、改名などの invalidate で対応表を取り直している間は、前回の行を伏せる。応答が返ると新しい結果が出る', async () => {
    const qc = newClient()
    autoReleaseLinks = true
    renderNav(qc)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
    const before = linkGates.length
    autoReleaseLinks = false
    linksInDb = [{ ...rawLink, crm_accounts: { name: '株式会社B' } }]

    // epoch は進めない（focus・online などのイベントなし）。取引先の改名の確定と同じく invalidate だけで取り直す
    await act(async () => {
      void qc.invalidateQueries({ queryKey: crmQueryKeys.accountProjectsByOrg('org1') })
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(linkGates.length).toBe(before + 1)
    expect(queryRows()).toBeNull()
    expect(screen.queryByRole('link', { name: /取引先: 株式会社B/ })).toBeNull()

    await releaseLinks(before)
    await waitFor(() => expect(screen.getByRole('link', { name: /取引先: 株式会社B/ })).toBeInTheDocument())
    expect(queryRows()).toBeNull()
  })

  it('対応表の取り直しが失敗したら伏せる（前回の行を信じない）', async () => {
    const qc = newClient()
    autoReleaseLinks = true
    renderNav(qc)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
    failLinks = true

    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(queryRows()).toBeNull())
  })
})
