import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useSpaceArchive } from '@/lib/hooks/useSpaceArchive'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

/** アーカイブ・復元が成功したら、横断の顧客一覧が数える space（crossSpaces）も古くする */

vi.mock('@/lib/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { id: 'user-1' }, loading: false, error: null }),
}))

const updateMock = vi.fn()
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 's1', name: 'A', archived_at: null }, error: null }) }) }),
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
})
