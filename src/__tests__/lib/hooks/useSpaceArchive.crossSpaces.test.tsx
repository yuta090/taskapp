import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useSpaceArchive } from '@/lib/hooks/useSpaceArchive'
import { useCrmCrossSpaces } from '@/lib/hooks/useCrmCrossSpaces'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

/** アーカイブ・復元が成功したら、横断の顧客一覧が数える space（crossSpaces）をその場で書き換え、古い印も付ける */

vi.mock('@/lib/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { id: 'user-1' }, loading: false, error: null }),
}))

const updateMock = vi.fn()
/** 横断の space の名前の取得（select().in()）の挙動。gate があればそれが解けるまで返さない・fail なら失敗させる */
const spaces = vi.hoisted(() => ({ gate: null as Promise<void> | null, fail: false }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 's1', name: 'A', archived_at: null }, error: null }) }),
        in: async () => {
          if (spaces.gate) await spaces.gate
          if (spaces.fail) return { data: null, error: new Error('boom') }
          return {
            data: [
              { id: 's1', name: 'A', org_id: 'org-1', archived_at: null },
              { id: 's2', name: 'B', org_id: 'org-1', archived_at: null },
            ],
            error: null,
          }
        },
      }),
      update: (...a: unknown[]) => {
        updateMock(...a)
        return { eq: () => Promise.resolve({ error: null }) }
      },
    }),
  }),
}))

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  return { qc, wrapper }
}

const crossKey = crmQueryKeys.crossSpaces('org-1', ['s1', 's2'])

beforeEach(() => {
  vi.clearAllMocks()
  spaces.gate = null
  spaces.fail = false
})

describe('useSpaceArchive — 横断の space の名前', () => {
  it('アーカイブに成功したら、crossSpaces（どの組織・どの space の組み合わせも）を古くする', async () => {
    const { qc, wrapper } = setup()
    qc.setQueryData(crossKey, [{ id: 's1', name: 'A', org_id: 'org-1', archived_at: null }])
    qc.setQueryData(crmQueryKeys.crossSpaces('org-2', ['s9']), [])
    const { result } = renderHook(() => useSpaceArchive('s1'), { wrapper })
    expect(qc.getQueryState(crossKey)?.isInvalidated).toBe(false)

    await act(async () => {
      await result.current.archive()
    })
    await waitFor(() => expect(qc.getQueryState(crossKey)?.isInvalidated).toBe(true))
    expect(qc.getQueryState(crmQueryKeys.crossSpaces('org-2', ['s9']))?.isInvalidated).toBe(true)
  })

  it('復元に成功したときも古くする', async () => {
    const { qc, wrapper } = setup()
    qc.setQueryData(crossKey, [{ id: 's1', name: 'A', org_id: 'org-1', archived_at: '2026-12-01T00:00:00Z' }])
    const { result } = renderHook(() => useSpaceArchive('s1'), { wrapper })
    await act(async () => {
      await result.current.unarchive()
    })
    await waitFor(() => expect(qc.getQueryState(crossKey)?.isInvalidated).toBe(true))
  })

  it('アーカイブしたら、取り直しを待たず、crossSpaces のどの組み合わせでもその space の archived_at をその場で書き換える（ほかの space はそのまま）', async () => {
    const { qc, wrapper } = setup()
    qc.setQueryData(crossKey, [
      { id: 's1', name: 'A', org_id: 'org-1', archived_at: null },
      { id: 's2', name: 'B', org_id: 'org-1', archived_at: null },
    ])
    qc.setQueryData(crmQueryKeys.crossSpaces('org-2', ['s1']), [{ id: 's1', name: 'A', org_id: 'org-2', archived_at: null }])
    const { result } = renderHook(() => useSpaceArchive('s1'), { wrapper })
    await act(async () => {
      await result.current.archive()
    })
    const rows = qc.getQueryData<Array<{ id: string; archived_at: string | null }>>(crossKey)!
    expect(rows.find((r) => r.id === 's1')?.archived_at).toEqual(expect.any(String))
    expect(rows.find((r) => r.id === 's2')?.archived_at).toBeNull()
    expect(qc.getQueryData<Array<{ archived_at: string | null }>>(crmQueryKeys.crossSpaces('org-2', ['s1']))?.[0].archived_at).toEqual(
      expect.any(String)
    )
  })

  it('復元したら archived_at をその場で null に戻す', async () => {
    const { qc, wrapper } = setup()
    qc.setQueryData(crossKey, [{ id: 's1', name: 'A', org_id: 'org-1', archived_at: '2026-12-01T00:00:00Z' }])
    const { result } = renderHook(() => useSpaceArchive('s1'), { wrapper })
    await act(async () => {
      await result.current.unarchive()
    })
    expect(qc.getQueryData<Array<{ archived_at: string | null }>>(crossKey)?.[0].archived_at).toBeNull()
  })

  it('取り直しを保留しても（取得中のまま）、横断の一覧の対象（ok）から外れる。復元すれば戻る', async () => {
    const { qc, wrapper } = setup()
    const { result } = renderHook(
      () => ({ archive: useSpaceArchive('s1'), cross: useCrmCrossSpaces('org-1', ['s1', 's2'], true) }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.cross.info?.get('s1')?.ok).toBe(true))

    let release!: () => void
    spaces.gate = new Promise<void>((r) => {
      release = r
    })
    let archived!: Promise<void>
    act(() => {
      archived = result.current.archive.archive()
    })
    await waitFor(() => expect(result.current.cross.info?.get('s1')?.ok).toBe(false))
    expect(result.current.cross.info?.get('s2')?.ok).toBe(true)
    expect(qc.isFetching({ queryKey: crmQueryKeys.crossSpacesAll })).toBe(1) // 取り直しは保留のまま

    release()
    await act(async () => {
      await archived
    })
    spaces.gate = null
  })

  it('取り直しが失敗しても、書き換えた状態（アーカイブ済み）が残る', async () => {
    const { wrapper } = setup()
    const { result } = renderHook(
      () => ({ archive: useSpaceArchive('s1'), cross: useCrmCrossSpaces('org-1', ['s1', 's2'], true) }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.cross.info?.get('s1')?.ok).toBe(true))

    spaces.fail = true
    await act(async () => {
      await result.current.archive.archive()
    })
    await waitFor(() => expect(result.current.cross.info?.get('s1')?.ok).toBe(false))
    expect(result.current.cross.info?.get('s2')?.ok).toBe(true)
  })
})
