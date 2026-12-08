import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { IsRestoringProvider, onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { LeftNav } from '@/components/layout/LeftNav'
import { ActiveOrgContext, type ActiveOrgContextValue } from '@/lib/org/ActiveOrgProvider'
import { useCrmSpaceAccess } from '@/lib/hooks/useCrmAccess'
import { hasOp, makeSupabaseMock } from '../../lib/hooks/crmSupabaseMock'

/**
 * 左メニューのプロジェクトの下の「取引先: 〇〇」。実際の QueryClient で、権限の確認（crm_space_access）の流れを検証する。
 * きっかけ（開いた・focus・visibilitychange）より後に始まった取得の成功があるまでは、取引先名・URL を出さない
 */

const mocks = vi.hoisted(() => ({ client: null as unknown, projectLinks: vi.fn() }))

vi.mock('next/navigation', () => ({
  usePathname: () => '/org1/project/space1',
  useParams: () => ({ orgId: 'org1' }),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => mocks.client }))
vi.mock('@/lib/supabase/cached-auth', () => ({ getCachedUser: async () => ({ user: { id: 'user-me' }, error: null }) }))
vi.mock('@/lib/crm/access', () => ({ isCrmEnabledForOrg: () => true }))
vi.mock('@/lib/hooks/useCrmAccountProjects', () => ({
  useCrmAccountProjectsByProject: (...a: unknown[]) => mocks.projectLinks(...a),
}))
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

interface Gate {
  rows: Array<{ space_id: string; can_write: boolean }>
  release: () => void
}
/** crm_space_access の取得 1 回ごとに 1 つ。DB を読んだ時点の中身（rows）を持ち、release するまで返事を止める */
let gates: Gate[] = []
let accessInDb: Array<{ space_id: string; can_write: boolean }> = []
/** true の間は、取得を止めずにすぐ返す */
let autoRelease = false
/** true の間は、取得が失敗する */
let failAccess = false
/** 設定したら、自分のチェックの delete の返事をこの値で止める（resolve するまで返らない） */
let deleteGate: { promise: Promise<{ data: null; error: unknown }>; resolve: (error?: unknown) => void } | null = null

function setupDb() {
  const mock = makeSupabaseMock((call) => {
    if (call.table !== 'crm_space_access') return { data: [], error: null }
    // 設定の節（useCrmSpaceAccess）の読み書き。space 単位の一覧はすぐ返し、delete は deleteGate で止められる
    if (hasOp(call, 'delete')) {
      const gate = deleteGate
      const spaceId = call.ops.find((o) => o.op === 'eq' && o.args[0] === 'space_id')?.args[1]
      const apply = (error?: unknown) => {
        if (!error) accessInDb = accessInDb.filter((r) => r.space_id !== spaceId)
        return { data: null, error: error ?? null }
      }
      return gate ? gate.promise.then((r) => apply(r.error)) : apply()
    }
    if (call.ops.some((o) => o.op === 'eq' && o.args[0] === 'space_id') && hasOp(call, 'select')) {
      return { data: [{ space_id: 'sales1', org_id: 'org1', user_id: 'user-me', can_write: false }], error: null }
    }
    if (failAccess) return { data: null, error: new Error('boom') }
    const rows = accessInDb.map((r) => ({ ...r }))
    if (autoRelease) return { data: rows, error: null }
    return new Promise((resolve) => {
      gates.push({ rows, release: () => resolve({ data: rows, error: null }) })
    })
  })
  mocks.client = mock.client
  return mock
}

const link = { id: 'l1', spaceId: 'sales1', accountId: 'acc1', projectSpaceId: 'space1', accountName: '株式会社A' }

function renderNav(qc: QueryClient, restoring = false) {
  const value = {
    activeOrgId: 'org1',
    activeOrgName: 'テスト組織',
    orgs: [{ orgId: 'org1', orgName: 'テスト組織', role: 'owner' }],
    switchOrg: vi.fn(),
  } as unknown as ActiveOrgContextValue
  const tree = (isRestoring: boolean) => (
    <QueryClientProvider client={qc}>
      <IsRestoringProvider value={isRestoring}>
        <ActiveOrgContext.Provider value={value}>
          <LeftNav />
        </ActiveOrgContext.Provider>
      </IsRestoringProvider>
    </QueryClientProvider>
  )
  const view = render(tree(restoring))
  return { ...view, setRestoring: (v: boolean) => view.rerender(tree(v)) }
}

const queryRows = () => screen.queryByRole('link', { name: /取引先: 株式会社A/ })
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
/** 取得の返事を 1 つ返す（番号は、始まった順） */
const release = async (index: number) => {
  await act(async () => {
    gates[index].release()
    await new Promise((r) => setTimeout(r, 0))
  })
}

beforeEach(() => {
  onlineManager.setOnline(true)
  gates = []
  autoRelease = false
  failAccess = false
  deleteGate = null
  accessInDb = [
    { space_id: 'space1', can_write: false },
    { space_id: 'sales1', can_write: false },
  ]
  mocks.projectLinks.mockReturnValue({ rows: [link], isPending: false, isLoadingError: false })
  setupDb()
})

describe('LeftNav — 取引先の行は、きっかけ以降の権限確認が成功してから出す', () => {
  it('開いた直後は、権限の確認が成功するまで出さない。成功したら出る', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    // 前回のセッションのキャッシュ（取り消される前の権限）が残っている
    qc.setQueryData(['crm', 'access', 'mine', 'org1'], accessInDb)
    renderNav(qc)
    await settle()
    expect(gates.length).toBeGreaterThan(0)
    expect(queryRows()).toBeNull()

    await release(gates.length - 1)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
  })

  it('focus だけ（visibilitychange なし）でも権限を取り直し、成功したら表示が戻る', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    autoRelease = true
    renderNav(qc)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
    const before = gates.length
    autoRelease = false

    act(() => { window.dispatchEvent(new Event('focus')) })
    await settle()
    // 取り直しが始まり、成功するまでは伏せる
    expect(gates.length).toBe(before + 1)
    expect(queryRows()).toBeNull()

    await release(before)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
  })

  it('focus を変えずに offline→online しても権限を取り直す。権限なしの応答のあとは行が出ない', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    autoRelease = true
    renderNav(qc)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
    const before = gates.length
    // 通信が切れている間に、営業の閲覧権限が取り消される
    accessInDb = [{ space_id: 'space1', can_write: false }]
    autoRelease = false

    act(() => { onlineManager.setOnline(false) })
    await settle()
    act(() => { onlineManager.setOnline(true) })
    await settle()
    // 再接続で取り直しが始まり、返るまでは伏せる
    expect(gates.length).toBe(before + 1)
    expect(queryRows()).toBeNull()

    // 権限なしの応答が返っても出ない
    await release(before)
    await settle()
    expect(queryRows()).toBeNull()
  })

  it('きっかけより前に始まった古い取得が、後から成功しても表示しない。取り直しの結果（権限なし）に従う', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderNav(qc)
    await settle()
    // 開いたときの取得（権限あり）が止まったまま、タブに戻る。その間に権限が取り消される
    const old = gates.length - 1
    accessInDb = [{ space_id: 'space1', can_write: false }]
    act(() => { window.dispatchEvent(new Event('focus')) })
    await settle()
    expect(gates.length).toBe(old + 2)

    // 古い取得（権限あり）が先に成功で返る。きっかけより前に始まったので、表示を許さない
    await release(old)
    expect(queryRows()).toBeNull()

    // 取り直しが返る（権限なし）。取引先の行は出ない
    await release(old + 1)
    await settle()
    expect(queryRows()).toBeNull()
  })

  it('取り直しが失敗したら伏せる（前回の権限を信じない）', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    autoRelease = true
    renderNav(qc)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
    failAccess = true

    act(() => { window.dispatchEvent(new Event('focus')) })
    await settle()
    await waitFor(() => expect(queryRows()).toBeNull())
  })

  it('権限なしの応答のあと、キャッシュを権限ありに書き換えても行を出さない（表示は確認できた取得の結果だけ）', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    accessInDb = [{ space_id: 'space1', can_write: false }]
    autoRelease = true
    renderNav(qc)
    await settle()
    expect(queryRows()).toBeNull()

    // 楽観更新・遅れて復元された値などで、キャッシュだけが権限ありに差し替わる
    act(() => {
      qc.setQueryData(['crm', 'access', 'mine', 'org1'], [
        { space_id: 'space1', can_write: false },
        { space_id: 'sales1', can_write: false },
      ])
    })
    await settle()
    expect(queryRows()).toBeNull()
  })

  it('永続キャッシュの復元が終わるまで権限を取りに行かず、終わってから確認を始める', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    qc.setQueryData(['crm', 'access', 'mine', 'org1'], accessInDb)
    const nav = renderNav(qc, true)
    await settle()
    expect(gates).toHaveLength(0)
    expect(queryRows()).toBeNull()

    nav.setRestoring(false)
    await settle()
    expect(gates.length).toBeGreaterThan(0)
    expect(queryRows()).toBeNull()
    await release(gates.length - 1)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
  })
})

describe('LeftNav — 自分の権限を変えている間は、その space の取引先の行を伏せる', () => {
  function newDeleteGate() {
    let resolveFn: (error?: unknown) => void = () => {}
    const promise = new Promise<{ data: null; error: unknown }>((r) => { resolveFn = (error) => r({ data: null, error: error ?? null }) })
    deleteGate = { promise, resolve: resolveFn }
    return deleteGate
  }

  async function setup() {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderNav(qc)
    await settle()
    await release(gates.length - 1)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
    const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    const hook = renderHook(() => useCrmSpaceAccess({ spaceId: 'sales1', orgId: 'org1', meId: 'user-me' }), { wrapper })
    await waitFor(() => expect(hook.result.current.rows).toHaveLength(1))
    return { qc, hook }
  }

  it('削除前の権限取得が、削除の成功より先に返っても、削除後に行は出ない（確認し直しが成功するまで伏せる）', async () => {
    const { hook } = await setup()
    // 削除の前に始まった権限の取得（sales1 の権限あり）
    act(() => { window.dispatchEvent(new Event('focus')) })
    await settle()
    const before = gates.length - 1

    const gate = newDeleteGate()
    let p: Promise<void> = Promise.resolve()
    act(() => { p = hook.result.current.setLevel('user-me', 'none') })
    // 変えている間は伏せる
    await waitFor(() => expect(queryRows()).toBeNull())

    // 削除の前に始まった取得が、削除の成功より先に返る
    await release(before)
    expect(queryRows()).toBeNull()

    // 削除が成功する。確認し直しの取得が返るまでは、前の取得の結果で行を出さない
    const total = gates.length
    await act(async () => { gate.resolve(); await p; await new Promise((r) => setTimeout(r, 0)) })
    await waitFor(() => expect(gates.length).toBe(total + 1))
    expect(queryRows()).toBeNull()

    // 確認し直し（権限なし）が返っても出ない
    await release(total)
    await settle()
    expect(queryRows()).toBeNull()
  })

  it('削除が失敗したときも、確認し直しが成功するまで伏せ、成功したら戻す', async () => {
    const { hook } = await setup()
    const gate = newDeleteGate()
    let p: Promise<void> = Promise.resolve()
    act(() => { p = hook.result.current.setLevel('user-me', 'none'); p.catch(() => {}) })
    await waitFor(() => expect(queryRows()).toBeNull())

    const total = gates.length
    await act(async () => { gate.resolve(new Error('rls')); await p.catch(() => {}); await new Promise((r) => setTimeout(r, 0)) })
    await waitFor(() => expect(gates.length).toBe(total + 1))
    expect(queryRows()).toBeNull()

    await release(total)
    await waitFor(() => expect(queryRows()).toBeInTheDocument())
  })
})
