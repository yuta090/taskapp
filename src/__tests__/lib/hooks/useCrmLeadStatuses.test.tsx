import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, opArgs, type MockHandler } from './crmSupabaseMock'
import type { CrmLeadStatus } from '@/types/database'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmLeadStatuses } from '@/lib/hooks/useCrmLeadStatuses'

const SPACE = 'space-1'

function status(api: string, sort: number, over: Partial<CrmLeadStatus> = {}): CrmLeadStatus {
  return {
    id: `ls-${api}`,
    space_id: SPACE,
    org_id: 'org-1',
    created_by: null,
    updated_by: null,
    created_at: '2026-01-01T00:00:00+09:00',
    updated_at: '2026-01-01T00:00:00+09:00',
    api_name: api,
    label: api,
    sort_order: sort,
    is_default: false,
    is_converted: false,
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
  return renderHook(() => useCrmLeadStatuses({ spaceId: opts.spaceId ?? SPACE, enabled: opts.enabled }), { wrapper })
}

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

describe('useCrmLeadStatuses', () => {
  it('space のリード状況を sort_order 順で読み、既定・取引開始済みの状況も返す', async () => {
    const mock = setup(() => ({
      data: [status('取引開始済み', 3, { is_converted: true }), status('未対応', 1, { is_default: true }), status('対応中', 2)],
      error: null,
    }))
    const { result } = render(newClient())
    await waitFor(() => expect(result.current.statuses).toHaveLength(3))
    expect(mock.calls[0].table).toBe('crm_lead_statuses')
    expect(opArgs(mock.calls[0], 'eq')).toEqual(['space_id', SPACE])
    expect(result.current.statuses.map((s) => s.api_name)).toEqual(['未対応', '対応中', '取引開始済み'])
    expect(result.current.defaultStatus?.api_name).toBe('未対応')
    expect(result.current.convertedStatus?.api_name).toBe('取引開始済み')
    expect(result.current.statusLabels.get('対応中')).toBe('対応中')
  })

  it('enabled が false・space が無いときは取りに行かない', () => {
    const mock = setup(() => ({ data: [], error: null }))
    render(newClient(), { enabled: false })
    render(newClient(), { spaceId: '' })
    expect(mock.calls).toHaveLength(0)
  })

  it('読み込み中は空で isPending。毎回新しい空配列を返さない', () => {
    setup(() => new Promise(() => {}))
    const { result, rerender } = render(newClient())
    expect(result.current.isPending).toBe(true)
    const first = result.current.statuses
    rerender()
    expect(result.current.statuses).toBe(first)
    expect(result.current.defaultStatus).toBeNull()
  })

  it('並べ替えの RPC が比べる並びと同じ order by sort_order, api_name で読む（設定画面と同じキャッシュのため）', async () => {
    const mock = setup(() => ({ data: [], error: null }))
    render(newClient())
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    expect(mock.calls[0].ops.filter((o) => o.op === 'order').map((o) => o.args[0])).toEqual(['sort_order', 'api_name'])
  })
})
