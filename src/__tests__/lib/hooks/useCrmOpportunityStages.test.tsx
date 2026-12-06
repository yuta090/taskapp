import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, opArgs, type MockHandler } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { CrmOpportunityStage } from '@/types/database'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmOpportunityStages } from '@/lib/hooks/useCrmOpportunityStages'

const SPACE = 'space-1'

function stage(api: string, sort: number, over: Partial<CrmOpportunityStage> = {}): CrmOpportunityStage {
  return {
    id: `st-${api}`,
    space_id: SPACE,
    org_id: 'org-1',
    created_by: null,
    updated_by: null,
    created_at: '2026-01-01T00:00:00+09:00',
    updated_at: '2026-01-01T00:00:00+09:00',
    api_name: api,
    label: api,
    sort_order: sort,
    is_active: true,
    is_closed: false,
    is_won: false,
    is_post_win: false,
    is_default: false,
    default_probability: 20,
    forecast_category: 'Pipeline',
    ...over,
  }
}

function setup(handler: MockHandler) {
  const mock = makeSupabaseMock(handler)
  mocks.client = mock.client
  return mock
}

function render(qc: QueryClient, opts: { spaceId?: string; enabled?: boolean } = {}) {
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  return renderHook(() => useCrmOpportunityStages({ spaceId: opts.spaceId ?? SPACE, enabled: opts.enabled }), { wrapper })
}

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

describe('useCrmOpportunityStages', () => {
  it('space のフェーズを sort_order 順で読む。有効なものだけの一覧も返す', async () => {
    const mock = setup(() => ({ data: [stage('受注', 100, { is_closed: true, is_won: true }), stage('調査', 20), stage('旧', 5, { is_active: false })], error: null }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.stages).toHaveLength(3))
    expect(mock.calls[0].table).toBe('crm_opportunity_stages')
    expect(opArgs(mock.calls[0], 'eq')).toEqual(['space_id', SPACE])
    expect(opArgs(mock.calls[0], 'order')).toEqual(['sort_order', { ascending: true }])
    // 返ってきた順が違っても、手元で並び直す
    expect(result.current.stages.map((s) => s.api_name)).toEqual(['旧', '調査', '受注'])
    expect(result.current.activeStages.map((s) => s.api_name)).toEqual(['調査', '受注'])
  })

  it('キャッシュがあればすぐ返し、読み込み中の表示にしない', () => {
    setup(() => new Promise(() => {}))
    const qc = newClient()
    qc.setQueryData(crmQueryKeys.opportunityStages(SPACE), [stage('調査', 20)])
    const { result } = render(qc)
    expect(result.current.isPending).toBe(false)
    expect(result.current.stages.map((s) => s.api_name)).toEqual(['調査'])
  })

  it('読み込み中は共有の空配列を返す（参照が変わらない）', () => {
    setup(() => new Promise(() => {}))
    const { result, rerender } = render(newClient())
    const first = result.current.stages
    const firstActive = result.current.activeStages
    rerender()
    expect(result.current.stages).toBe(first)
    expect(result.current.activeStages).toBe(firstActive)
  })

  it('space が無い・enabled が false のときは取りに行かない', () => {
    const mock = setup(() => ({ data: [], error: null }))
    render(newClient(), { spaceId: '' })
    render(newClient(), { enabled: false })
    expect(mock.calls).toHaveLength(0)
  })

  it('並べ替えの RPC が比べる並びと同じ order by sort_order, api_name で読む（設定画面と同じキャッシュのため）', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    expect(mock.calls[0].ops.filter((o) => o.op === 'order').map((o) => o.args[0])).toEqual(['sort_order', 'api_name'])
  })
})
