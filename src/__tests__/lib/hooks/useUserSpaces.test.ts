import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { useUserSpaces } from '@/lib/hooks/useUserSpaces'

/**
 * useUserSpaces — ユーザーが所属する全spaceを取得するフック。
 * STRUCTUREティア(設定・接続構成)のため staleTime: 5分 を明示する(freshness tiers)。
 * 既存のrefetch()が['userSpaces']を無効化する挙動(useSpaceGroups/useSpaceArchive等の
 * mutation側が依拠する経路)を確認する。
 */

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>()
  return { ...actual, useQuery: vi.fn(actual.useQuery) }
})

vi.mock('@/lib/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { id: 'user-1' }, loading: false, error: null }),
}))

const mockSelect = vi.fn()
const mockEqUser = vi.fn()
const mockOrder = vi.fn()
const mockRange = vi.fn()

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ from: vi.fn(() => ({ select: mockSelect })) }),
}))

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const Wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children)
  return { Wrapper, queryClient }
}

/** thenable(=await可能)なビルダ。 */
function builder(rows: Record<string, unknown>[]) {
  return {
    then: (resolve: (v: { data: typeof rows; error: null }) => unknown) => resolve({ data: rows, error: null }),
  }
}

describe('useUserSpaces', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSelect.mockReturnValue({ eq: mockEqUser })
    mockEqUser.mockReturnValue({ order: mockOrder })
    mockOrder.mockReturnValue({ range: mockRange })
    mockRange.mockReturnValue(builder([]))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('staleTimeはSTRUCTUREティア(5分)を明示する（mount時サイレントSWRで背景refetchは効かせる）', async () => {
    const { Wrapper } = createWrapper()

    renderHook(() => useUserSpaces(), { wrapper: Wrapper })

    await waitFor(() => expect(useQuery).toHaveBeenCalled())
    const options = (useQuery as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as Record<
      string,
      unknown
    >
    expect(options.staleTime).toBe(5 * 60_000)
  })

  it('refetch()は[\'userSpaces\']クエリを無効化する（グループ/アーカイブmutationが依拠する経路の回帰）', async () => {
    const { Wrapper, queryClient } = createWrapper()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    const { result } = renderHook(() => useUserSpaces(), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.refetch()
    })

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['userSpaces'] })
  })

  // useCanEditSpace(s) が「まだ取れていない」「失敗した」を区別して編集不可側に倒すために使う。
  // 既存の loading（userLoading || isLoading）の意味は変えない。
  it('取得が終わるまで isPending は true、終われば false になる', async () => {
    const { Wrapper } = createWrapper()
    const { result } = renderHook(() => useUserSpaces(), { wrapper: Wrapper })

    expect(result.current.isPending).toBe(true)
    await waitFor(() => expect(result.current.isPending).toBe(false))
  })

  // useCrmInspector のように spaces を effect の依存に入れる呼び出し側が、取得中・失敗中に毎回新しい [] を受け取って
  // 再描画ループ（effect → setInspector → 再描画 → 新しい []）にならないよう、空のときの配列は同じ参照を返す
  it('取得中・失敗中の spaces は、再描画しても同じ空配列の参照を返す', async () => {
    mockRange.mockReturnValue({
      then: (_resolve: unknown, reject: (e: Error) => unknown) => reject(new Error('boom')),
    })
    const { Wrapper } = createWrapper()
    const { result, rerender } = renderHook(() => useUserSpaces(), { wrapper: Wrapper })

    const whilePending = result.current.spaces
    expect(whilePending).toEqual([])
    rerender()
    expect(result.current.spaces).toBe(whilePending)

    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    expect(result.current.spaces).toBe(whilePending)
  })

  it('一度も取れないまま失敗すると isLoadingError が true になる', async () => {
    mockRange.mockReturnValue({
      then: (
        resolve: (v: { data: null; error: null }) => unknown,
        reject: (e: Error) => unknown
      ) => reject(new Error('boom')),
    })
    const { Wrapper } = createWrapper()
    const { result } = renderHook(() => useUserSpaces(), { wrapper: Wrapper })

    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    expect(result.current.isPending).toBe(false)
  })

  // 呼び出し側(useCanEditSpace(s))が「前回取れた役割を使い続けてよいか」を isLoadingError
  // だけで判定できるようにするための回帰: 一度取れたあとの裏の取り直し失敗は isLoadingError=false
  it('データが取れたあとの裏の取り直しが失敗しても isLoadingError は false のまま（前回のデータは残る）', async () => {
    mockRange.mockReturnValueOnce(builder([{ role: 'editor', space_id: 's1', spaces: null }]))
    const { Wrapper, queryClient } = createWrapper()
    const { result } = renderHook(() => useUserSpaces(), { wrapper: Wrapper })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.spaces).toHaveLength(1)

    mockRange.mockReturnValue({
      then: (
        _resolve: (v: { data: null; error: null }) => unknown,
        reject: (e: Error) => unknown
      ) => reject(new Error('boom')),
    })

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['userSpaces'] })
    })

    expect(result.current.isLoadingError).toBe(false)
    // 前回取れたデータはそのまま残る（DBに問い合わせ直すまでの最後の砦）
    expect(result.current.spaces).toHaveLength(1)
  })

  // 所属が PostgREST の上限（1,000 件）を超える利用者でも、後ろのページの所属を取りこぼさない
  // （useCrmAccountProjects が「作成済みのプロジェクトが候補にあるか」で確認待ちを解くため）
  describe('所属一覧のページング', () => {
    const rows = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        role: 'editor',
        space_id: `s${from + i}`,
        spaces: {
          id: `s${from + i}`,
          name: `P${from + i}`,
          org_id: 'o1',
          archived_at: null,
          group_id: null,
          sort_order: 0,
          organizations: { name: 'Org' },
        },
      }))

    it('space_id で並べ、1,000 件ずつ range で全ページ読む（2 ページ目の所属も返る）', async () => {
      mockRange.mockImplementation((from: number) =>
        builder(from === 0 ? rows(0, 1000) : rows(1000, 5)),
      )
      const { Wrapper } = createWrapper()
      const { result } = renderHook(() => useUserSpaces(), { wrapper: Wrapper })

      await waitFor(() => expect(result.current.loading).toBe(false))
      expect(mockOrder).toHaveBeenCalledWith('space_id', { ascending: true })
      expect(mockRange.mock.calls).toEqual([[0, 999], [1000, 1999]])
      expect(result.current.spaces).toHaveLength(1005)
      expect(result.current.spaces.some((s) => s.id === 's1004')).toBe(true)
    })

    it('2 ページ目が失敗したら、1 ページ目だけを返さず全体が失敗する', async () => {
      mockRange.mockImplementation((from: number) =>
        from === 0
          ? builder(rows(0, 1000))
          : { then: (resolve: (v: { data: null; error: Error }) => unknown) => resolve({ data: null, error: new Error('page2 down') }) },
      )
      const { Wrapper } = createWrapper()
      const { result } = renderHook(() => useUserSpaces(), { wrapper: Wrapper })

      await waitFor(() => expect(result.current.isLoadingError).toBe(true))
      expect(result.current.spaces).toEqual([])
      expect(result.current.error).toBe('page2 down')
    })
  })
})
