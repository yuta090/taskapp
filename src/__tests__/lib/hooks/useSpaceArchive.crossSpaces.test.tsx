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
const spaces = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
  /** true なら、gate は次の 1 回の取得だけを止める（そのあとの取得は止めない） */
  gateOnce: false,
  fail: false,
  /** DB 上の s1 のアーカイブ状態（update が成功したら変わる） */
  s1ArchivedAt: null as string | null,
}))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 's1', name: 'A', archived_at: null }, error: null }) }),
        in: async () => {
          // 応答の中身は、DB を読んだ時点（止める前）の状態で決まる
          const gate = spaces.gate
          if (spaces.gateOnce) spaces.gate = null
          const data = [
            { id: 's1', name: 'A', org_id: 'org-1', archived_at: spaces.s1ArchivedAt },
            { id: 's2', name: 'B', org_id: 'org-1', archived_at: null },
          ]
          if (gate) await gate
          if (spaces.fail) return { data: null, error: new Error('boom') }
          return { data, error: null }
        },
      }),
      update: (...a: unknown[]) => {
        updateMock(...a)
        spaces.s1ArchivedAt = (a[0] as { archived_at: string | null }).archived_at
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
  spaces.gateOnce = false
  spaces.fail = false
  spaces.s1ArchivedAt = null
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

  it('初回の取得の途中でアーカイブしても、止めていた古い応答が後から返って一覧に残らない', async () => {
    const { wrapper } = setup()
    let release!: () => void
    spaces.gate = new Promise<void>((r) => {
      release = r
    })
    spaces.gateOnce = true
    const { result } = renderHook(
      () => ({ archive: useSpaceArchive('s1'), cross: useCrmCrossSpaces('org-1', ['s1', 's2'], true) }),
      { wrapper }
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.cross.info).toBeNull() // 初回の取得が止まっている（手元に値が無い）

    let done!: Promise<void>
    act(() => {
      done = result.current.archive.archive()
    })
    await new Promise((r) => setTimeout(r, 20)) // DB の更新は済んだ
    // 止めていた古い応答（更新前の状態）を、更新のあとで返す
    release()
    await act(async () => {
      await done
    })
    await new Promise((r) => setTimeout(r, 40))
    await waitFor(() => expect(result.current.cross.info).not.toBeNull())
    expect(result.current.cross.info?.get('s1')?.ok).toBe(false)
    expect(result.current.cross.info?.get('s2')?.ok).toBe(true)
  })

  it('初回の取得の途中で復元しても、止めていた古い応答（アーカイブ済み）が後から返って残らない', async () => {
    const { wrapper } = setup()
    spaces.s1ArchivedAt = '2026-12-01T00:00:00Z'
    let release!: () => void
    spaces.gate = new Promise<void>((r) => {
      release = r
    })
    spaces.gateOnce = true
    const { result } = renderHook(
      () => ({ archive: useSpaceArchive('s1'), cross: useCrmCrossSpaces('org-1', ['s1', 's2'], true) }),
      { wrapper }
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.cross.info).toBeNull()

    let done!: Promise<void>
    act(() => {
      done = result.current.archive.unarchive()
    })
    await new Promise((r) => setTimeout(r, 20)) // DB の更新は済んだ
    // 止めていた古い応答（更新前の状態）を、更新のあとで返す
    release()
    await act(async () => {
      await done
    })
    await new Promise((r) => setTimeout(r, 40))
    await waitFor(() => expect(result.current.cross.info).not.toBeNull())
    expect(result.current.cross.info?.get('s1')?.ok).toBe(true)
  })
})
