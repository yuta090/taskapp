import React, { useEffect, useReducer } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, waitFor, act } from '@testing-library/react'
import { useQueryClient, useQuery, dehydrate, QueryClient as RQQueryClient, type QueryClient } from '@tanstack/react-query'
import type { PersistedClient } from '@tanstack/react-query-persist-client'
import { QueryProvider, PERSIST_BUSTER } from '@/components/providers/QueryProvider'

type AuthEvent = 'SIGNED_OUT' | 'SIGNED_IN' | 'INITIAL_SESSION' | 'TOKEN_REFRESHED' | 'MFA_CHALLENGE_VERIFIED'
type Session = { user: { id: string; email?: string } } | null

let authCallback: (event: AuthEvent, session: Session) => void = () => {}
const mockUnsubscribe = vi.fn()
const mockGetSession = vi.fn()

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      getSession: (...args: unknown[]) => mockGetSession(...args),
      onAuthStateChange: (cb: (event: AuthEvent, session: Session) => void) => {
        authCallback = cb
        return { data: { subscription: { unsubscribe: mockUnsubscribe } } }
      },
    },
  }),
}))

const mockClearActiveOrgId = vi.fn()
vi.mock('@/lib/org/activeOrg', () => ({
  clearActiveOrgId: (...args: unknown[]) => mockClearActiveOrgId(...args),
}))

const mockInvalidateCachedUser = vi.fn()
vi.mock('@/lib/supabase/cached-auth', () => ({
  invalidateCachedUser: (...args: unknown[]) => mockInvalidateCachedUser(...args),
}))

// signOutAndLeave() 自身が既にフルページ遷移するため、その最中に onAuthStateChange の
// SIGNED_OUT が発火しても二重リロードしないようにするためのガード。既定は false（実行中でない）
let mockSignOutInProgress = false
vi.mock('@/lib/auth/signOutClient', () => ({
  isSignOutInProgress: () => mockSignOutInProgress,
}))

const idbGet = vi.fn()
const idbSet = vi.fn()
const idbDel = vi.fn()
const idbKeys = vi.fn()

vi.mock('idb-keyval', () => ({
  get: (...args: unknown[]) => idbGet(...args),
  set: (...args: unknown[]) => idbSet(...args),
  del: (...args: unknown[]) => idbDel(...args),
  keys: (...args: unknown[]) => idbKeys(...args),
}))

const LEGACY_KEY = 'taskapp-query-cache'
const scopedKey = (uid: string) => `${LEGACY_KEY}:${uid}`

/** Build a realistic PersistedClient payload using the real `dehydrate()`,
 *  instead of hand-rolling the internal dehydrated-query shape.
 *  Stamps the current PERSIST_BUSTER by default so restore tests still
 *  hydrate; pass a stale buster to simulate a cache written by an older
 *  build (which must be discarded on restore). */
function buildPersistedClient(
  entries: Array<{ queryKey: unknown[]; data: unknown }>,
  buster: string = PERSIST_BUSTER,
): PersistedClient {
  const qc = new RQQueryClient()
  for (const entry of entries) {
    qc.setQueryData(entry.queryKey, entry.data)
  }
  return {
    timestamp: Date.now(),
    buster,
    clientState: dehydrate(qc),
  }
}

function sessionFor(uid: string): Session {
  return { user: { id: uid, email: `${uid}@example.com` } }
}

// Reads directly from the query cache instead of using `useQuery` — a real
// `useQuery({ queryKey: [...] })` would attempt its own background fetch
// (there is no queryFn registered here), racing with and overwriting the
// values under test. This probe only observes cache writes made via
// setQueryData / hydrate / the QueryProvider auth listener.
function Probe({ onClient }: { onClient: (qc: QueryClient) => void }) {
  const qc = useQueryClient()
  const [, forceRender] = useReducer((c: number) => c + 1, 0)
  useEffect(() => {
    onClient(qc)
    const unsubscribe = qc.getQueryCache().subscribe(() => forceRender())
    return unsubscribe
  }, [qc, onClient])
  const data = qc.getQueryData<{ id: string } | null>(['currentUser'])
  return <div data-testid="user">{data === null ? 'null' : data ? data.id : 'undefined'}</div>
}

describe('QueryProvider', () => {
  let capturedClient: QueryClient | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    capturedClient = null
    idbGet.mockResolvedValue(undefined)
    idbKeys.mockResolvedValue([])
    mockGetSession.mockResolvedValue({ data: { session: null } })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function renderProvider() {
    return render(
      <QueryProvider>
        <Probe onClient={(qc) => { capturedClient = qc }} />
      </QueryProvider>
    )
  }

  // --- CRITICAL: cross-tenant leak regression -----------------------------
  it('never restores another user\'s data on a cross-load user switch (A closes tab, B signs in)', async () => {
    // A's scoped IDB entry, AND (simulating leftover data from the earlier
    // buggy "single fixed key" design) the legacy unscoped key — both
    // contain A's private data.
    const aData = buildPersistedClient([
      { queryKey: ['userSpaces', 'user-A', false], data: [{ id: 'space-A-secret' }] },
    ])
    idbGet.mockImplementation(async (key: string) => {
      if (key === scopedKey('user-A')) return aData
      if (key === LEGACY_KEY) return aData
      return undefined
    })
    // The browser now has user B's session (A never signed out; B signed in
    // on the same device).
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-B') } })

    renderProvider()

    await waitFor(() => {
      expect(capturedClient).not.toBeNull()
    })
    await waitFor(() => {
      expect(capturedClient!.getQueryData(['currentUser'])).not.toBe(undefined)
    })

    // B's identity is what's seeded...
    expect(capturedClient!.getQueryData<{ id: string }>(['currentUser'])?.id).toBe('user-B')
    // ...and A's private data must never have entered B's cache, via either
    // the scoped-for-A key or the legacy unscoped key.
    expect(capturedClient!.getQueryData(['userSpaces', 'user-A', false])).toBe(undefined)
    expect(idbGet).not.toHaveBeenCalledWith(LEGACY_KEY)
  })

  // --- same-user restore must still work (anti "空振り" regression) -------
  it('restores the current user\'s own persisted cache (same-user reload)', async () => {
    const aData = buildPersistedClient([
      { queryKey: ['userSpaces', 'user-A', false], data: [{ id: 'space-A-1' }] },
    ])
    idbGet.mockImplementation(async (key: string) => {
      if (key === scopedKey('user-A')) return aData
      return undefined
    })
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

    renderProvider()

    await waitFor(() => {
      expect(capturedClient!.getQueryData(['userSpaces', 'user-A', false])).toEqual([
        { id: 'space-A-1' },
      ])
    })
  })

  // --- no session → default-deny -------------------------------------------
  it('restores nothing and never touches IDB when there is no session', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null } })

    renderProvider()

    await waitFor(() => {
      expect(mockGetSession).toHaveBeenCalled()
    })
    await waitFor(() => {
      expect(capturedClient!.getQueryData(['currentUser'])).toBe(null)
    })

    // Only the one-time legacy-key purge (`del`) may touch IDB; restoreClient
    // itself must never call `get` while uid is unknown.
    expect(idbGet).not.toHaveBeenCalled()
  })

  // 書き込みは1秒に1回へまとめられる(QueryProviderの永続化デバウンス)ため、
  // 以下の3件は実時間の waitFor ではなく fake timers で確実に1秒進めて確認する。
  describe('永続化デバウンスを跨ぐ書き込み内容の確認(fake timers)', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    async function flushMicrotasks() {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
    }

    async function advance(ms: number) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
      })
    }

    // --- PII exclusion -------------------------------------------------------
    it('never persists the currentUser query to IDB (excluded from dehydrate)', async () => {
      mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

      renderProvider()
      await flushMicrotasks()
      expect(capturedClient).not.toBeNull()
      expect(capturedClient!.getQueryData(['currentUser'])).not.toBe(undefined)

      act(() => {
        capturedClient!.setQueryData(['userSpaces', 'user-A', false], [{ id: 's1' }])
      })
      await advance(1000)

      expect(idbSet).toHaveBeenCalled()
      for (const [, persistedClient] of idbSet.mock.calls as Array<[string, PersistedClient]>) {
        const hasCurrentUser = persistedClient.clientState.queries.some(
          (q) => q.queryKey[0] === 'currentUser'
        )
        expect(hasCurrentUser).toBe(false)
      }
    })

    // ファイル一覧の「検索結果」は、打鍵の切れ目ごとに別キーが生まれ、1件あたり最大500件ぶんの
    // 本文を含む。IDB が肥大すると他ページの初回描画まで遅くなるので永続しない。
    // 全件一覧(検索なし)はキャッシュ優先で即描画したいので、そちらは永続する。
    it('ファイル一覧の検索結果は IDB に載せず、全件一覧は載せる', async () => {
      mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

      renderProvider()
      await flushMicrotasks()
      expect(capturedClient).not.toBeNull()

      act(() => {
        capturedClient!.setQueryData(['files', 'space-1', 'v2'], { files: [{ id: 'f1' }], hasMore: false })
        capturedClient!.setQueryData(['files', 'space-1', 'v2', 'search', { q: '請求' }], {
          files: [{ id: 'f2' }],
          hasMore: false,
        })
      })
      await advance(1000)

      expect(idbSet).toHaveBeenCalled()
      const persisted = (idbSet.mock.calls as Array<[string, PersistedClient]>).at(-1)![1]
      const keys = persisted.clientState.queries.map((q) => q.queryKey)

      expect(keys).toContainEqual(['files', 'space-1', 'v2'])
      expect(keys.some((k) => k[0] === 'files' && k[3] === 'search')).toBe(false)
    })

    // 営業機能の一覧のサーバー検索(['crm','search',…])も、打鍵の切れ目ごとに別キーが生まれ
    // 1件あたり最大201行を含むので永続しない。全件の一覧(['crm','accounts',…])は永続する。
    it('営業機能の検索結果は IDB に載せず、全件の一覧は載せる', async () => {
      mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

      renderProvider()
      await flushMicrotasks()
      expect(capturedClient).not.toBeNull()

      act(() => {
        capturedClient!.setQueryData(['crm', 'accounts', 'space-1'], [{ id: 'a1' }])
        capturedClient!.setQueryData(['crm', 'search', 'accounts', 'space-1', '山田', ''], {
          rows: [{ id: 'a2' }],
          hasMore: false,
        })
      })
      await advance(1000)

      expect(idbSet).toHaveBeenCalled()
      const persisted = (idbSet.mock.calls as Array<[string, PersistedClient]>).at(-1)![1]
      const keys = persisted.clientState.queries.map((q) => q.queryKey)

      expect(keys).toContainEqual(['crm', 'accounts', 'space-1'])
      expect(keys.some((k) => k[0] === 'crm' && k[1] === 'search')).toBe(false)
    })

    // 取引先とプロジェクトの結びつき（取引先ごと・LeftNav 用）は、権限を外された人に古い名前・営業 space の id 入りの
    // リンクを出さないよう、IDB に載せない（今のセッションで RLS を通った取得結果だけを出す）
    it('取引先とプロジェクトの結びつきは IDB に載せず、全件の一覧は載せる', async () => {
      mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

      renderProvider()
      await flushMicrotasks()
      expect(capturedClient).not.toBeNull()

      act(() => {
        capturedClient!.setQueryData(['crm', 'accounts', 'space-1'], [{ id: 'a1' }])
        capturedClient!.setQueryData(['crm', 'account-projects', 'space-1', 'acc-1', 'v1'], [{ id: 'l1' }])
        capturedClient!.setQueryData(['crm', 'account-projects-by-org', 'org-1', 'proj-1', 'v1'], [{ id: 'l1' }])
      })
      await advance(1000)

      const persisted = (idbSet.mock.calls as Array<[string, PersistedClient]>).at(-1)![1]
      const keys = persisted.clientState.queries.map((q) => q.queryKey)
      expect(keys).toContainEqual(['crm', 'accounts', 'space-1'])
      expect(keys.some((k) => k[0] === 'crm' && (k[1] === 'account-projects' || k[1] === 'account-projects-by-org'))).toBe(false)
    })

    // 選択肢の設定画面の一覧(['crm','picklist-settings',…])は楽観更新の途中の並びを持つ。
    // 永続すると次に開いたとき DB と違う並びから並べ替えを始め、誤って競合になるので載せない
    it('選択肢の設定画面の一覧は IDB に載せない', async () => {
      mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

      renderProvider()
      await flushMicrotasks()
      expect(capturedClient).not.toBeNull()

      act(() => {
        capturedClient!.setQueryData(['crm', 'accounts', 'space-1'], [{ id: 'a1' }])
        capturedClient!.setQueryData(['crm', 'picklist-settings', 'stage', 'space-1', 'v1'], [{ id: 's1' }])
      })
      await advance(1000)

      const persisted = (idbSet.mock.calls as Array<[string, PersistedClient]>).at(-1)![1]
      const keys = persisted.clientState.queries.map((q) => q.queryKey)
      expect(keys).toContainEqual(['crm', 'accounts', 'space-1'])
      expect(keys.some((k) => k[0] === 'crm' && k[1] === 'picklist-settings')).toBe(false)
    })

    // Salesforce の接続(['crm','sf-connection',…])は組織 ID・接続先を持つ。端末に残さず、
    // 接続から戻ったときに古い「未接続」が先に出ないよう毎回読み直す
    it('Salesforce の接続は IDB に載せない', async () => {
      mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

      renderProvider()
      await flushMicrotasks()
      await advance(0)

      act(() => {
        capturedClient!.setQueryData(['crm', 'accounts', 'space-1'], [{ id: 'a1' }])
        capturedClient!.setQueryData(['crm', 'sf-connection', 'space-1', 'v1'], { sf_org_id: '00D' })
      })
      await advance(1000)

      const persisted = (idbSet.mock.calls as Array<[string, PersistedClient]>).at(-1)![1]
      const keys = persisted.clientState.queries.map((q) => q.queryKey)
      expect(keys).toContainEqual(['crm', 'accounts', 'space-1'])
      expect(keys.some((k) => k[0] === 'crm' && k[1] === 'sf-connection')).toBe(false)
    })

    // 一覧の見方(['crm','saved-views',…])も楽観更新の途中の条件を持つ。残すと、DB に届かなかった
    // 上書きが再読み込みのあとに出て、そのまま当てられる
    it('一覧の見方は IDB に載せない', async () => {
      mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

      renderProvider()
      await flushMicrotasks()
      expect(capturedClient).not.toBeNull()

      act(() => {
        capturedClient!.setQueryData(['crm', 'accounts', 'space-1'], [{ id: 'a1' }])
        capturedClient!.setQueryData(['crm', 'saved-views', 'space-1', 'user-A', 'v1'], [{ id: 'v1' }])
      })
      await advance(1000)

      const persisted = (idbSet.mock.calls as Array<[string, PersistedClient]>).at(-1)![1]
      const keys = persisted.clientState.queries.map((q) => q.queryKey)
      expect(keys).toContainEqual(['crm', 'accounts', 'space-1'])
      expect(keys.some((k) => k[0] === 'crm' && k[1] === 'saved-views')).toBe(false)
    })

    // 組織メンバー一覧(['orgMembers', orgId])は、メンバー一覧画面でメールを出すために
    // メールアドレスを持つ。currentUser と同じ理由で、ディスク(IDB)には残さない
    // （取り直しは安い。個人情報がブラウザに居残る場所を増やさない）。
    it('組織メンバー一覧(メールを含む)は IDB に載せない', async () => {
      mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

      renderProvider()
      await flushMicrotasks()
      expect(capturedClient).not.toBeNull()

      act(() => {
        capturedClient!.setQueryData(['orgMembers', 'org-1'], [
          { userId: 'u1', role: 'owner', email: 'owner@example.com' },
        ])
        capturedClient!.setQueryData(['userSpaces', 'user-A', false], [{ id: 's1' }])
      })
      await advance(1000)

      expect(idbSet).toHaveBeenCalled()
      const persisted = (idbSet.mock.calls as Array<[string, PersistedClient]>).at(-1)![1]
      const keys = persisted.clientState.queries.map((q) => q.queryKey)

      expect(keys.some((k) => k[0] === 'orgMembers')).toBe(false)
    })

    // GitHub Issue の紐付け候補検索(useIssueLinkCandidates)は、打鍵の切れ目ごとに
    // 別キーが生まれる検索結果を IDB に載せない。空の検索語(候補の一覧)は載せてよい
    // （表示速度レビューでの是正・ファイル検索と同じ理由・2026-09-11）。
    it('GitHub Issue の紐付け候補検索は IDB に載せず、空の検索は載せる', async () => {
      mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

      renderProvider()
      await flushMicrotasks()
      expect(capturedClient).not.toBeNull()

      act(() => {
        capturedClient!.setQueryData(['space-github-issue-candidates', ['repo-1'], ''], [{ id: 'i1' }])
        capturedClient!.setQueryData(['space-github-issue-candidates', ['repo-1'], '42'], [{ id: 'i2' }])
      })
      await advance(1000)

      expect(idbSet).toHaveBeenCalled()
      const persisted = (idbSet.mock.calls as Array<[string, PersistedClient]>).at(-1)![1]
      const keys = persisted.clientState.queries.map((q) => q.queryKey)

      expect(keys).toContainEqual(['space-github-issue-candidates', ['repo-1'], ''])
      expect(
        keys.some((k) => k[0] === 'space-github-issue-candidates' && k[2] === '42')
      ).toBe(false)
    })

    // GitHub の接続状態(github-connection-status)・github_installations の1行
    // (github-installation)は、組織の外での操作（別の人が接続/解除）で切り替わりうる。
    // stripeStatus と同じ理由で IDB に載せない（取り直しは安く、古い「未接続」を
    // 出し続けるほうが害が大きい）。
    it('GitHub の接続状態(github-connection-status)・github-installation は IDB に載せない', async () => {
      mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

      renderProvider()
      await flushMicrotasks()
      expect(capturedClient).not.toBeNull()

      act(() => {
        capturedClient!.setQueryData(['github-connection-status', 'org-1'], { connected: true })
        capturedClient!.setQueryData(['github-installation', 'org-1'], { id: 'install-1' })
        capturedClient!.setQueryData(['userSpaces', 'user-A', false], [{ id: 's1' }])
      })
      await advance(1000)

      expect(idbSet).toHaveBeenCalled()
      const persisted = (idbSet.mock.calls as Array<[string, PersistedClient]>).at(-1)![1]
      const keys = persisted.clientState.queries.map((q) => q.queryKey)

      expect(keys.some((k) => k[0] === 'github-connection-status')).toBe(false)
      expect(keys.some((k) => k[0] === 'github-installation')).toBe(false)
      expect(keys).toContainEqual(['userSpaces', 'user-A', false])
    })
  })

  // --- legacy-key migration ---------------------------------------------------
  it('purges the legacy unscoped IDB key on startup', async () => {
    renderProvider()

    await waitFor(() => {
      expect(idbDel).toHaveBeenCalledWith(LEGACY_KEY)
    })
  })

  // --- SIGNED_OUT clears everything (existing regression) --------------------
  it('deletes all taskapp-query-cache* IDB keys on SIGNED_OUT', async () => {
    idbKeys.mockResolvedValue([
      'taskapp-query-cache',
      'taskapp-query-cache:user-A',
      'taskapp-query-cache:user-B',
      'some-other-app-key',
    ])
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

    renderProvider()
    await waitFor(() => {
      expect(capturedClient).not.toBeNull()
    })

    act(() => {
      authCallback('SIGNED_OUT', null)
    })

    await waitFor(() => {
      expect(idbDel).toHaveBeenCalledWith('taskapp-query-cache:user-A')
    })
    expect(idbDel).toHaveBeenCalledWith('taskapp-query-cache')
    expect(idbDel).toHaveBeenCalledWith('taskapp-query-cache:user-B')
    expect(idbDel).not.toHaveBeenCalledWith('some-other-app-key')
  })

  // --- SIGNED_OUT also clears the active-org cookie ---------------------------
  // 以前は SIGNED_OUT でキャッシュ(IDB/react-query)だけを消しており、active org の cookie は
  // 残っていた。サインアウト→別ユーザーでサインイン（リロード無し）をすると、Bの最初の描画で
  // Aが選んでいた org id の cookie がそのまま読まれてしまう（ActiveOrgProvider は cookie を
  // 「まだ知らないユーザーの初回選択」として一度だけ信用するため）。clearActiveOrgId() が
  // 存在するのに呼ばれていなかった（src/lib/org/activeOrg.ts）
  it('clears the active-org cookie on SIGNED_OUT', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await waitFor(() => {
      expect(capturedClient).not.toBeNull()
    })

    act(() => {
      authCallback('SIGNED_OUT', null)
    })

    await waitFor(() => {
      expect(mockClearActiveOrgId).toHaveBeenCalledTimes(1)
    })
  })

  // --- currentUser stays in sync with auth events -----------------------------
  it('sets currentUser query data to null on SIGNED_OUT', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const { getByTestId } = renderProvider()

    await waitFor(() => {
      expect(getByTestId('user').textContent).toBe('user-A')
    })

    act(() => {
      authCallback('SIGNED_OUT', null)
    })

    await waitFor(() => {
      expect(getByTestId('user').textContent).toBe('null')
    })
  })

  // --- cache-buster: stale-shape persisted cache is discarded, not hydrated -
  // Regression for the production crash where a query changed persisted data
  // shape (channelMessages: ChannelMessageRow[] via useQuery → InfiniteData
  // via useInfiniteQuery) while keeping the same queryKey. Returning users'
  // old array-shaped entry hydrated into the InfiniteQueryObserver and threw
  // `Cannot read properties of undefined (reading 'length')`. A buster bump
  // must drop the whole stale blob so no incompatible shape is ever restored.
  it('discards a persisted cache written under a stale buster (does not hydrate old-shape entries)', async () => {
    // Old build's cache: array-shaped channelMessages (the pre-infinite shape)
    // stamped with a buster that no longer matches the current one.
    const staleData = buildPersistedClient(
      [{ queryKey: ['channelMessages', 'org-1', 'space-1'], data: [{ id: 'm1' }, { id: 'm2' }] }],
      'stale-old-buster',
    )
    idbGet.mockImplementation(async (key: string) => {
      if (key === scopedKey('user-A')) return staleData
      return undefined
    })
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

    renderProvider()

    await waitFor(() => {
      expect(capturedClient).not.toBeNull()
    })
    await waitFor(() => {
      expect(capturedClient!.getQueryData(['currentUser'])).not.toBe(undefined)
    })

    // The stale entry must NOT be present in the cache (whole blob discarded).
    expect(capturedClient!.getQueryData(['channelMessages', 'org-1', 'space-1'])).toBe(undefined)
    // And the stale user-scoped blob is removed from IDB on buster mismatch.
    await waitFor(() => {
      expect(idbDel).toHaveBeenCalledWith(scopedKey('user-A'))
    })
  })

  it('still restores a persisted cache stamped with the current buster', async () => {
    // Same key, but written by the current build (matching buster) → restored.
    const freshData = buildPersistedClient([
      { queryKey: ['userSpaces', 'user-A', false], data: [{ id: 'space-A-1' }] },
    ]) // defaults to PERSIST_BUSTER
    idbGet.mockImplementation(async (key: string) => {
      if (key === scopedKey('user-A')) return freshData
      return undefined
    })
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })

    renderProvider()

    await waitFor(() => {
      expect(capturedClient!.getQueryData(['userSpaces', 'user-A', false])).toEqual([
        { id: 'space-A-1' },
      ])
    })
  })

  it('PERSIST_BUSTER is a stable non-empty constant (not a build hash)', () => {
    // A build-hash buster would wipe every user's cache on every deploy,
    // defeating persistence. It must be a hand-bumped constant.
    expect(typeof PERSIST_BUSTER).toBe('string')
    expect(PERSIST_BUSTER.length).toBeGreaterThan(0)
  })

  // --- freshness tiers: refetchOnWindowFocusはアプリ全体では無効化しない -------------
  // ball ownership(誰の番か)の唯一の更新経路であるuseTasks/useMeetings(realtime/ポーリング
  // 無し)がフォーカス再取得に依拠しているため、ルート集約された単一QueryProviderで
  // refetchOnWindowFocus:false にするとその経路ごと奪ってしまう(code review指摘で撤回)。
  // ちらつきの根因はremount+isFetching描画であり、layout永続化+STRUCTURE staleTime+
  // isPending描画規約で別途解消する。ここでは既定(false固定化しない)ことだけを保証する。
  it('does not force refetchOnWindowFocus to false in the default query options', async () => {
    renderProvider()

    await waitFor(() => {
      expect(capturedClient).not.toBeNull()
    })
    expect(capturedClient!.getDefaultOptions().queries?.refetchOnWindowFocus).not.toBe(false)
  })

  it('updates currentUser query data on SIGNED_IN / TOKEN_REFRESHED', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const { getByTestId } = renderProvider()

    await waitFor(() => {
      expect(getByTestId('user').textContent).toBe('user-A')
    })

    act(() => {
      authCallback('TOKEN_REFRESHED', sessionFor('user-A'))
    })
    await waitFor(() => {
      expect(getByTestId('user').textContent).toBe('user-A')
    })

    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-B'))
    })
    await waitFor(() => {
      expect(getByTestId('user').textContent).toBe('user-B')
    })
  })

  // 起動時のユーザー確認の待ちを減らす（案A）: INITIAL_SESSION は起動直後に自然に届くが、
  // 既に本人だと分かっている（restoreClient が getSession() で先に同じ user id を確立済み）
  // 場合にまで毎回キャッシュを消すと、認証サーバーへの往復が2回に割れてしまう。
  // ユーザー識別が実際に変わった場合（別人・null→本人）は、これまでどおり消す
  it('INITIAL_SESSION で同じユーザーのままなら、認証キャッシュ(getCachedUser)を消さない', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const { getByTestId } = renderProvider()
    await waitFor(() => expect(getByTestId('user').textContent).toBe('user-A'))
    mockInvalidateCachedUser.mockClear()

    act(() => {
      authCallback('INITIAL_SESSION', sessionFor('user-A'))
    })

    await waitFor(() => expect(getByTestId('user').textContent).toBe('user-A'))
    expect(mockInvalidateCachedUser).not.toHaveBeenCalled()
  })

  it('INITIAL_SESSION でユーザーが変わっていれば、認証キャッシュを消す', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const { getByTestId } = renderProvider()
    await waitFor(() => expect(getByTestId('user').textContent).toBe('user-A'))
    mockInvalidateCachedUser.mockClear()

    act(() => {
      authCallback('INITIAL_SESSION', sessionFor('user-B'))
    })

    await waitFor(() => expect(getByTestId('user').textContent).toBe('user-B'))
    expect(mockInvalidateCachedUser).toHaveBeenCalled()
  })

  it('INITIAL_SESSION が初回の識別確立（null→本人）なら、認証キャッシュを消す', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null } })
    const { getByTestId } = renderProvider()
    await waitFor(() => expect(getByTestId('user').textContent).toBe('null'))
    mockInvalidateCachedUser.mockClear()

    act(() => {
      authCallback('INITIAL_SESSION', sessionFor('user-A'))
    })

    await waitFor(() => expect(getByTestId('user').textContent).toBe('user-A'))
    expect(mockInvalidateCachedUser).toHaveBeenCalled()
  })

  it('SIGNED_OUT・SIGNED_IN・TOKEN_REFRESHED は、ユーザーが同じでもこれまでどおり認証キャッシュを消す', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const { getByTestId } = renderProvider()
    await waitFor(() => expect(getByTestId('user').textContent).toBe('user-A'))

    mockInvalidateCachedUser.mockClear()
    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-A'))
    })
    await waitFor(() => expect(mockInvalidateCachedUser).toHaveBeenCalledTimes(1))

    mockInvalidateCachedUser.mockClear()
    act(() => {
      authCallback('TOKEN_REFRESHED', sessionFor('user-A'))
    })
    await waitFor(() => expect(mockInvalidateCachedUser).toHaveBeenCalledTimes(1))

    mockInvalidateCachedUser.mockClear()
    act(() => {
      authCallback('SIGNED_OUT', null)
    })
    await waitFor(() => expect(mockInvalidateCachedUser).toHaveBeenCalledTimes(1))
  })

  // --- MFA recovery: 二要素認証コード入力後は orgMemberships を必ず取り直す ------------------
  // パスワードログイン直後（aal1）は org_memberships が 42501 で失敗し、/login/mfa は門番の
  // 対象外パスなのでリダイレクトも起きない。そのままコード入力を終えて router.replace で
  // 戻っても（フルリロードではないため）ActiveOrgProvider は再マウントされず、
  // orgsStatus は 'unknown' のまま固定されてしまう（ApiSettings が「権限を確認中...」を
  // 永久に出し続ける）。MFA_CHALLENGE_VERIFIED を受けたら明示的に取り直す
  it('invalidates orgMemberships on MFA_CHALLENGE_VERIFIED', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await waitFor(() => {
      expect(capturedClient).not.toBeNull()
    })
    const invalidateSpy = vi.spyOn(capturedClient!, 'invalidateQueries')

    act(() => {
      authCallback('MFA_CHALLENGE_VERIFIED', sessionFor('user-A'))
    })

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['orgMemberships'] })
    })
  })

  // 通常の SIGNED_IN（タブ再フォーカス等でも supabase-js が発火し得る）では取り直さない。
  // ユーザー識別の変化はキャッシュクリアで既に処理済みなので、ここでも取り直すとフォーカスの
  // たびに毎回フェッチが増える
  it('does NOT invalidate orgMemberships on plain SIGNED_IN', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await waitFor(() => {
      expect(capturedClient).not.toBeNull()
    })
    const invalidateSpy = vi.spyOn(capturedClient!, 'invalidateQueries')

    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-A'))
    })

    // 他の非同期処理が終わるのを一拍待ってから、呼ばれていないことを確認する
    await waitFor(() => {
      expect(capturedClient!.getQueryData<{ id: string }>(['currentUser'])?.id).toBe('user-A')
    })
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['orgMemberships'] })
  })
})

// --- ハードリセット: ログアウト/別ユーザーへのサインインをフルリロード無しで行うと、
// ルート常駐のクライアント状態（ActiveOrgProvider・query observer・モジュール変数）が前の
// ユーザーのデータを持ったまま残ってしまう。signOutAndLeave() 経由のログアウトは自身で
// フルページ遷移するため対象外（isSignOutInProgress() で判定）。それ以外の経路
// （フォーム外でセッションが切れた等）で SIGNED_OUT / ユーザー識別変化を検知したときは、
// 保護されたページ（未ログインで開けるページ以外）にいる場合だけ、ここでフルリロードする。
describe('QueryProvider — 認証状態変化でのハードリセット', () => {
  const originalLocation = window.location

  function stubLocation(pathname: string) {
    const reloadSpy = vi.fn()
    Object.defineProperty(window, 'location', {
      value: { ...window.location, pathname, reload: reloadSpy },
      writable: true,
      configurable: true,
    })
    return reloadSpy
  }

  function Probe({ onClient }: { onClient: (qc: QueryClient) => void }) {
    const qc = useQueryClient()
    useEffect(() => {
      onClient(qc)
    }, [qc, onClient])
    return null
  }

  function renderProvider() {
    let client: QueryClient | null = null
    render(
      <QueryProvider>
        <Probe onClient={(qc) => { client = qc }} />
      </QueryProvider>
    )
    return () => client
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockSignOutInProgress = false
    idbGet.mockResolvedValue(undefined)
    idbKeys.mockResolvedValue([])
    mockGetSession.mockResolvedValue({ data: { session: null } })
    sessionStorage.clear()
  })

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true,
    })
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('保護されたページで SIGNED_OUT を検知したらフルリロードする', async () => {
    const reloadSpy = stubLocation('/org-1/inbox')
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const getClient = renderProvider()
    await waitFor(() => expect(getClient()).not.toBeNull())

    act(() => {
      authCallback('SIGNED_OUT', null)
    })

    await waitFor(() => {
      expect(reloadSpy).toHaveBeenCalledTimes(1)
    })
  })

  it('/login など未ログインで開けるページでは SIGNED_OUT でもリロードしない', async () => {
    const reloadSpy = stubLocation('/login')
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const getClient = renderProvider()
    await waitFor(() => expect(getClient()).not.toBeNull())

    act(() => {
      authCallback('SIGNED_OUT', null)
    })

    // clearActiveOrgId 等、他の同期処理が終わるのを一拍待つ
    await waitFor(() => {
      expect(mockClearActiveOrgId).toHaveBeenCalled()
    })
    expect(reloadSpy).not.toHaveBeenCalled()
  })

  it('signOutAndLeave() 実行中（自分でフルページ遷移する）はリロードしない（二重リロード防止）', async () => {
    const reloadSpy = stubLocation('/org-1/inbox')
    mockSignOutInProgress = true
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const getClient = renderProvider()
    await waitFor(() => expect(getClient()).not.toBeNull())

    act(() => {
      authCallback('SIGNED_OUT', null)
    })

    await waitFor(() => {
      expect(mockClearActiveOrgId).toHaveBeenCalled()
    })
    expect(reloadSpy).not.toHaveBeenCalled()
  })

  it('保護されたページで SIGNED_IN のユーザー識別が変わったらフルリロードする（A→B）', async () => {
    const reloadSpy = stubLocation('/org-1/inbox')
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const getClient = renderProvider()
    await waitFor(() => expect(getClient()).not.toBeNull())
    await waitFor(() => expect(getClient()!.getQueryData(['currentUser'])).not.toBe(undefined))

    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-B'))
    })

    await waitFor(() => {
      expect(reloadSpy).toHaveBeenCalledTimes(1)
    })
  })

  it('同一ユーザーの SIGNED_IN（A→A）ではリロードしない', async () => {
    const reloadSpy = stubLocation('/org-1/inbox')
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const getClient = renderProvider()
    await waitFor(() => expect(getClient()).not.toBeNull())
    await waitFor(() => expect(getClient()!.getQueryData(['currentUser'])).not.toBe(undefined))

    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-A'))
    })

    await waitFor(() => {
      expect(getClient()!.getQueryData<{ id: string }>(['currentUser'])?.id).toBe('user-A')
    })
    expect(reloadSpy).not.toHaveBeenCalled()
  })

  it('初回セッション確立（null→B）ではリロードしない（サインイン識別の"変化"ではないため）', async () => {
    const reloadSpy = stubLocation('/org-1/inbox')
    mockGetSession.mockResolvedValue({ data: { session: null } })
    const getClient = renderProvider()
    await waitFor(() => expect(getClient()).not.toBeNull())
    await waitFor(() => expect(getClient()!.getQueryData(['currentUser'])).toBe(null))

    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-B'))
    })

    await waitFor(() => {
      expect(getClient()!.getQueryData<{ id: string }>(['currentUser'])?.id).toBe('user-B')
    })
    expect(reloadSpy).not.toHaveBeenCalled()
  })

  it('10秒以内の連続トリガーは2回目以降リロードしない（sessionStorage の時間ガード）', async () => {
    const reloadSpy = stubLocation('/org-1/inbox')
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const getClient = renderProvider()
    await waitFor(() => expect(getClient()).not.toBeNull())

    act(() => {
      authCallback('SIGNED_OUT', null)
    })
    await waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1))

    // 直後にもう一度 SIGNED_OUT（例: 何らかの理由でイベントが重複発火）
    act(() => {
      authCallback('SIGNED_OUT', null)
    })
    await waitFor(() => expect(mockClearActiveOrgId).toHaveBeenCalledTimes(2))
    // ガードにより2回目はリロードされない
    expect(reloadSpy).toHaveBeenCalledTimes(1)
  })

  it('10秒経過後の再トリガーは再びリロードする', async () => {
    const reloadSpy = stubLocation('/org-1/inbox')
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const dateSpy = vi.spyOn(Date, 'now')
    try {
      dateSpy.mockReturnValue(1_000_000)
      const getClient = renderProvider()
      await waitFor(() => expect(getClient()).not.toBeNull())

      act(() => {
        authCallback('SIGNED_OUT', null)
      })
      await waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1))

      dateSpy.mockReturnValue(1_000_000 + 10_000)
      act(() => {
        authCallback('SIGNED_OUT', null)
      })
      await waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(2))
    } finally {
      dateSpy.mockRestore()
    }
  })

  it('sessionStorage が使えなくても（例外を投げても）リロードは続行する', async () => {
    const reloadSpy = stubLocation('/org-1/inbox')
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('sessionStorage blocked (private browsing)')
    })
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('sessionStorage blocked (private browsing)')
    })
    try {
      const getClient = renderProvider()
      await waitFor(() => expect(getClient()).not.toBeNull())

      act(() => {
        authCallback('SIGNED_OUT', null)
      })

      await waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1))
    } finally {
      getItemSpy.mockRestore()
      setItemSpy.mockRestore()
    }
  })

  it('未ログインで開けるページでは SIGNED_IN のユーザー識別が変わってもリロードしない', async () => {
    const reloadSpy = stubLocation('/login')
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const getClient = renderProvider()
    await waitFor(() => expect(getClient()).not.toBeNull())
    await waitFor(() => expect(getClient()!.getQueryData(['currentUser'])).not.toBe(undefined))

    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-B'))
    })

    await waitFor(() => {
      expect(getClient()!.getQueryData<{ id: string }>(['currentUser'])?.id).toBe('user-B')
    })
    expect(reloadSpy).not.toHaveBeenCalled()
  })

  it('保護されたページで TOKEN_REFRESHED によるユーザー識別変化もフルリロードする', async () => {
    const reloadSpy = stubLocation('/org-1/inbox')
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const getClient = renderProvider()
    await waitFor(() => expect(getClient()).not.toBeNull())
    await waitFor(() => expect(getClient()!.getQueryData(['currentUser'])).not.toBe(undefined))

    act(() => {
      authCallback('TOKEN_REFRESHED', sessionFor('user-B'))
    })

    await waitFor(() => {
      expect(reloadSpy).toHaveBeenCalledTimes(1)
    })
  })

  it('保護されたページで INITIAL_SESSION によるユーザー識別変化もフルリロードする', async () => {
    const reloadSpy = stubLocation('/org-1/inbox')
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const getClient = renderProvider()
    await waitFor(() => expect(getClient()).not.toBeNull())
    await waitFor(() => expect(getClient()!.getQueryData(['currentUser'])).not.toBe(undefined))

    act(() => {
      authCallback('INITIAL_SESSION', sessionFor('user-B'))
    })

    await waitFor(() => {
      expect(reloadSpy).toHaveBeenCalledTimes(1)
    })
  })
})

// --- 永続化の間引きと後始末 -------------------------------------------------
// react-query の persistQueryClientSubscribe はキャッシュの added/removed/updated
// イベントごとに persistClient を呼ぶ（間引きなし）。プロジェクトのタスクを全件読む
// ようにしたため1回の書き込みが大きくなり、IDB への set を1秒に1回へまとめる。
// 加えて「身元(uid)が変わったら二度と書かない」粘着停止を持つ（過去のクロステナント
// 事故の再発防止・Fable裁定）。fake timers を使うため、この describe だけ独立させる。
describe('QueryProvider — 永続化の間引き(1秒デバウンス)と粘着停止', () => {
  let capturedClient: QueryClient | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    capturedClient = null
    mockSignOutInProgress = false
    idbGet.mockResolvedValue(undefined)
    idbKeys.mockResolvedValue([])
    mockGetSession.mockResolvedValue({ data: { session: null } })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function renderProvider() {
    return render(
      <QueryProvider>
        <Probe onClient={(qc) => { capturedClient = qc }} />
      </QueryProvider>
    )
  }

  /** 進行中のマイクロタスク（restoreClient の await 等）を吐き出すだけで、
   *  タイマーは1msも進めない。 */
  async function flushMicrotasks() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
  }

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }

  it('1秒以内に複数回更新しても set は1回だけ、内容は最後の更新のもの', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()
    expect(capturedClient).not.toBeNull()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
      capturedClient!.setQueryData(['probe'], 'v2')
      capturedClient!.setQueryData(['probe'], 'v3')
    })
    await flushMicrotasks()
    expect(idbSet).not.toHaveBeenCalled()

    await advance(1000)

    expect(idbSet).toHaveBeenCalledTimes(1)
    const [key, persisted] = idbSet.mock.calls[0] as [string, PersistedClient]
    expect(key).toBe(scopedKey('user-A'))
    const probeQuery = persisted.clientState.queries.find((q) => q.queryKey[0] === 'probe')
    expect(probeQuery?.state.data).toBe('v3')
  })

  it('1秒未満で SIGNED_OUT すると予約が破棄され、set は呼ばれない', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await advance(500)

    act(() => {
      authCallback('SIGNED_OUT', null)
    })
    await flushMicrotasks()

    await advance(2000)

    expect(idbSet).not.toHaveBeenCalled()
  })

  it('uid が A→B に変わると予約が破棄され、以後も一切書き込まない', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await advance(500)

    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-B'))
    })
    await flushMicrotasks()

    await advance(2000)
    expect(idbSet).not.toHaveBeenCalled()

    // 切り替え後にさらに更新しても、二度と書き込まれない
    act(() => {
      capturedClient!.setQueryData(['probe'], 'v2')
    })
    await advance(2000)

    expect(idbSet).not.toHaveBeenCalled()
  })

  it('SIGNED_OUT 後に同じ A で SIGNED_IN しても書き込みは再開しない（粘着）', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()

    act(() => {
      authCallback('SIGNED_OUT', null)
    })
    await flushMicrotasks()

    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-A'))
    })
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await advance(2000)

    expect(idbSet).not.toHaveBeenCalled()
  })

  it('ログイン画面（セッション無し）で始まった文書は、後から同タブでログインしても書き込まない', async () => {
    // B の箱に既存データがある想定（他の文書がすでに永続化している）
    const bData = buildPersistedClient([
      { queryKey: ['userSpaces', 'user-B', false], data: [{ id: 'space-B-1' }] },
    ])
    idbGet.mockImplementation(async (key: string) => {
      if (key === scopedKey('user-B')) return bData
      return undefined
    })
    mockGetSession.mockResolvedValue({ data: { session: null } })

    renderProvider()
    await flushMicrotasks()

    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-B'))
    })
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await advance(2000)

    expect(idbSet).not.toHaveBeenCalled()
  })

  it('同じ人のまま TOKEN_REFRESHED / SIGNED_IN が続いても、更新は本人の箱に書き込まれる', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()

    act(() => {
      authCallback('TOKEN_REFRESHED', sessionFor('user-A'))
    })
    await flushMicrotasks()
    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-A'))
    })
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await advance(1000)

    expect(idbSet).toHaveBeenCalledTimes(1)
    const [key] = idbSet.mock.calls[0] as [string, PersistedClient]
    expect(key).toBe(scopedKey('user-A'))
  })

  it('INITIAL_SESSION が getSession の解決より先に届いても、後にAの箱へ永続化される', async () => {
    let resolveSession!: (v: { data: { session: Session } }) => void
    mockGetSession.mockImplementation(
      () => new Promise((resolve) => { resolveSession = resolve })
    )
    renderProvider()
    expect(capturedClient).not.toBeNull()

    act(() => {
      authCallback('INITIAL_SESSION', sessionFor('user-A'))
    })
    await flushMicrotasks()
    expect(idbSet).not.toHaveBeenCalled()

    await act(async () => {
      resolveSession({ data: { session: sessionFor('user-A') } })
      await vi.advanceTimersByTimeAsync(0)
    })

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await advance(1000)

    expect(idbSet).toHaveBeenCalledTimes(1)
    const [key] = idbSet.mock.calls[0] as [string, PersistedClient]
    expect(key).toBe(scopedKey('user-A'))
  })

  it('INITIAL_SESSION が getSession の解決より後に届いても、Aの箱へ永続化される', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()

    act(() => {
      authCallback('INITIAL_SESSION', sessionFor('user-A'))
    })
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await advance(1000)

    expect(idbSet).toHaveBeenCalledTimes(1)
    const [key] = idbSet.mock.calls[0] as [string, PersistedClient]
    expect(key).toBe(scopedKey('user-A'))
  })

  it('書き込みの最中に身元が変わったら、set 完了後に自分の箱を消す（後始末）', async () => {
    let resolveSet!: () => void
    idbSet.mockImplementation(() => new Promise<void>((resolve) => { resolveSet = resolve }))
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })

    // タイマーを発火させて flush() に入る（set は未解決のまま止まる）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(idbSet).toHaveBeenCalledTimes(1)
    expect(idbDel).not.toHaveBeenCalledWith(scopedKey('user-A'))

    // set の解決前に身元が変わる（SIGNED_OUT）
    act(() => {
      authCallback('SIGNED_OUT', null)
    })

    // set を解決させる
    await act(async () => {
      resolveSet()
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(idbDel).toHaveBeenCalledWith(scopedKey('user-A'))
  })

  it('予約中に Provider が unmount されたら、その後タイマーを進めても set されない', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    const { unmount } = renderProvider()
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    unmount()

    await advance(2000)

    expect(idbSet).not.toHaveBeenCalled()
  })

  it('set が reject しても外に投げない（unhandled rejection にならない）', async () => {
    idbSet.mockRejectedValue(new Error('QuotaExceededError'))
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()

    const onUnhandledRejection = vi.fn()
    process.on('unhandledRejection', onUnhandledRejection)

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })

    await advance(1000)
    // reject 後の後始末(del)も含めて、マイクロタスクをもう一度吐き出す
    await flushMicrotasks()

    process.off('unhandledRejection', onUnhandledRejection)
    expect(onUnhandledRejection).not.toHaveBeenCalled()
    expect(idbSet).toHaveBeenCalledTimes(1)
  })

  // --- レビュー指摘1: StrictMode の二重effectでcleanupが粘着停止しない -------------
  // Next 16 は開発既定で StrictMode がオンになる。子effectを「実行→片付け→再実行」する
  // ため、cleanup で disablePersistence()（粘着・二度と戻らない）を呼ぶと、persister は
  // useState に保持されたまま生き残るので、開発環境ではこの文書が一度も保存されなくなる。
  it('StrictMode の二重effectでも、初回マウント後は1秒後に set が呼ばれる', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    render(
      <React.StrictMode>
        <QueryProvider>
          <Probe onClient={(qc) => { capturedClient = qc }} />
        </QueryProvider>
      </React.StrictMode>
    )
    await flushMicrotasks()
    expect(capturedClient).not.toBeNull()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await advance(1000)

    expect(idbSet).toHaveBeenCalledTimes(1)
  })

  // --- レビュー指摘2(a): uid交代の粘着が「一度きり」ではなく持続することの回帰確認 -----
  it('SIGNED_IN(B) の後に SIGNED_IN(A) に戻っても、粘着停止したまま書き込まれない', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()

    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-B'))
    })
    await flushMicrotasks()
    act(() => {
      authCallback('SIGNED_IN', sessionFor('user-A'))
    })
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await advance(2000)

    expect(idbSet).not.toHaveBeenCalled()
  })

  // --- レビュー指摘2(b): boundUid !== null の default-deny の回帰確認 ----------------
  it('セッション無しで起動すると、更新しても set されない（taskapp-query-cache:null にも書かない）', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null } })
    renderProvider()
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await advance(2000)

    expect(idbSet).not.toHaveBeenCalled()
    expect(idbSet).not.toHaveBeenCalledWith('taskapp-query-cache:null', expect.anything())
  })

  // --- レビュー指摘3: set 完了後の del も try/catch で包む --------------------------
  it('set 完了後の del が失敗しても外に投げない（unhandled rejection にならない）', async () => {
    let resolveSet!: () => void
    idbSet.mockImplementation(() => new Promise<void>((resolve) => { resolveSet = resolve }))
    idbDel.mockImplementation(async (key: string) => {
      if (key === scopedKey('user-A')) throw new Error('IDB del failed')
      return undefined
    })
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(idbSet).toHaveBeenCalledTimes(1)

    act(() => {
      authCallback('SIGNED_OUT', null)
    })

    const onUnhandledRejection = vi.fn()
    process.on('unhandledRejection', onUnhandledRejection)
    // unhandledRejection の発火は実時間のイベントループに乗るため、ここだけ実タイマーに戻す
    vi.useRealTimers()
    resolveSet()
    await new Promise((resolve) => setTimeout(resolve, 20))
    process.off('unhandledRejection', onUnhandledRejection)

    expect(idbDel).toHaveBeenCalledWith(scopedKey('user-A'))
    expect(onUnhandledRejection).not.toHaveBeenCalled()
  })

  // --- レビュー指摘4: signOut 実行中は書かない(メイン判断済み・書かない側に倒す) -------
  it('isSignOutInProgress() が true の間は、更新しても set されない', async () => {
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()

    mockSignOutInProgress = true

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await advance(2000)

    expect(idbSet).not.toHaveBeenCalled()
  })

  it('set の最中に isSignOutInProgress() が true になったら、set の後で del される', async () => {
    let resolveSet!: () => void
    idbSet.mockImplementation(() => new Promise<void>((resolve) => { resolveSet = resolve }))
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
    renderProvider()
    await flushMicrotasks()

    act(() => {
      capturedClient!.setQueryData(['probe'], 'v1')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(idbSet).toHaveBeenCalledTimes(1)
    expect(idbDel).not.toHaveBeenCalledWith(scopedKey('user-A'))

    mockSignOutInProgress = true

    await act(async () => {
      resolveSet()
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(idbDel).toHaveBeenCalledWith(scopedKey('user-A'))
  })
})

describe('QueryProvider — 復元したキャッシュは表示したあと取り直す', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    idbGet.mockResolvedValue(undefined)
    idbKeys.mockResolvedValue([])
    mockGetSession.mockResolvedValue({ data: { session: sessionFor('user-A') } })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function restoreFrom(entries: Array<{ queryKey: unknown[]; data: unknown }>) {
    const persisted = buildPersistedClient(entries)
    idbGet.mockImplementation(async (key: string) => (key === scopedKey('user-A') ? persisted : undefined))
  }

  function Reader({
    queryKey,
    queryFn,
    staleTime,
  }: {
    queryKey: unknown[]
    queryFn: () => Promise<unknown>
    staleTime?: number
  }) {
    // staleTime: undefined を明示すると QueryProvider の既定(2分)を上書きして 0 になるため、指定があるときだけ渡す
    const { data } = useQuery({ queryKey, queryFn, retry: false, ...(staleTime !== undefined ? { staleTime } : {}) })
    return <div data-testid="rows">{data === undefined ? 'none' : JSON.stringify(data)}</div>
  }

  function renderReader(props: React.ComponentProps<typeof Reader>) {
    return render(
      <QueryProvider>
        <Reader {...props} />
      </QueryProvider>
    )
  }

  it('staleTime 内の保存でも、先に保存の内容を出し、1回取り直して新しい内容に置き換える', async () => {
    restoreFrom([{ queryKey: ['rows', 'a'], data: ['old'] }])
    let resolveFetch!: (v: string[]) => void
    const queryFn = vi.fn(() => new Promise<string[]>((resolve) => { resolveFetch = resolve }))

    const { getByTestId } = renderReader({ queryKey: ['rows', 'a'], queryFn })

    // 取り直しが返る前は、保存の内容が出ている
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1))
    expect(getByTestId('rows').textContent).toBe('["old"]')

    await act(async () => { resolveFetch(['new']) })
    await waitFor(() => expect(getByTestId('rows').textContent).toBe('["new"]'))
    expect(queryFn).toHaveBeenCalledTimes(1)
  })

  it('自前で staleTime 5分を持つクエリでも取り直す', async () => {
    restoreFrom([{ queryKey: ['rows', 'long'], data: ['old'] }])
    const queryFn = vi.fn(async () => ['new'])

    const { getByTestId } = renderReader({ queryKey: ['rows', 'long'], queryFn, staleTime: 5 * 60_000 })

    await waitFor(() => expect(getByTestId('rows').textContent).toBe('["new"]'))
    expect(queryFn).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['Notion のマッピング提案', ['notionMappingProposal', 'org', 'conn', 'db']],
    ['kintone のマッピング提案', ['kintoneMappingProposal', 'org', 'conn', 'app']],
    ['チャンネルの履歴', ['channelMessages', 'org', 'space']],
  ])('除外リストの %s は取り直さない', async (_label, queryKey) => {
    restoreFrom([{ queryKey, data: ['old'] }])
    const queryFn = vi.fn(async () => ['new'])

    const { getByTestId } = renderReader({ queryKey, queryFn, staleTime: 5 * 60_000 })

    await waitFor(() => expect(getByTestId('rows').textContent).toBe('["old"]'))
    // 取り直しが走る余地を与えてから確かめる
    await new Promise((r) => setTimeout(r, 50))
    expect(queryFn).not.toHaveBeenCalled()
    expect(getByTestId('rows').textContent).toBe('["old"]')
  })

  // 営業の閲覧権限を外されたあとの再読み込みで、保存済みの取引先名・営業 space の id が先に出ない（取り直しが失敗しても残らない）
  it('取引先とプロジェクトの結びつきは、保存があっても復元せず、取得した結果だけを出す', async () => {
    const accountProjectsKey = ['crm', 'account-projects', 'space-1', 'acc-1', 'v1']
    const byProjectKey = ['crm', 'account-projects-by-org', 'org-1', 'proj-1', 'v1']
    restoreFrom([
      { queryKey: ['crm', 'accounts', 'space-1'], data: ['old-accounts'] },
      { queryKey: accountProjectsKey, data: ['old-links'] },
      { queryKey: byProjectKey, data: ['old-links'] },
    ])
    // 取り直しは返さない（失敗・通信中でも、保存の内容が出ないことを確かめる）
    const neverResolves = () => new Promise<string[]>(() => {})

    const accounts = renderReader({ queryKey: ['crm', 'accounts', 'space-1'], queryFn: neverResolves })
    await waitFor(() => expect(accounts.getByTestId('rows').textContent).toBe('["old-accounts"]'))
    accounts.unmount()

    const byAccount = renderReader({ queryKey: accountProjectsKey, queryFn: neverResolves })
    const byProject = renderReader({ queryKey: byProjectKey, queryFn: neverResolves })
    await new Promise((r) => setTimeout(r, 50))
    expect(byAccount.getAllByTestId('rows')[0].textContent).toBe('none')
    expect(byProject.getAllByTestId('rows').at(-1)!.textContent).toBe('none')
  })

  it('currentUser は取り直さない', async () => {
    const queryFn = vi.fn(async () => ({ id: 'other' }))

    const { getByTestId } = renderReader({ queryKey: ['currentUser'], queryFn })

    // restoreClient が getSession() の結果を入れる
    await waitFor(() => expect(getByTestId('rows').textContent).toContain('user-A'))
    await new Promise((r) => setTimeout(r, 50))
    expect(queryFn).not.toHaveBeenCalled()
  })

  it('取り直しが失敗しても、保存の内容は表示に残る', async () => {
    restoreFrom([{ queryKey: ['rows', 'fail'], data: ['old'] }])
    const queryFn = vi.fn(async (): Promise<string[]> => { throw new Error('offline') })

    const { getByTestId } = renderReader({ queryKey: ['rows', 'fail'], queryFn })

    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 50))
    expect(getByTestId('rows').textContent).toBe('["old"]')
  })
})
