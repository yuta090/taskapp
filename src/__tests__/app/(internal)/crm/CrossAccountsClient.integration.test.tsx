import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider, focusManager, onlineManager } from '@tanstack/react-query'
import { makeSupabaseMock, opArgs } from '../../../lib/hooks/crmSupabaseMock'

// 画面（CrossAccountsClient）と本物のフック（useCrmCrossAccounts）をつないで、権限の確認中の表示を確かめる
const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({ createClient: () => mocks.client }))
vi.mock('@/lib/supabase/cached-auth', () => ({
  getCachedUser: async () => ({ user: { id: 'user-me' }, error: null }),
}))
vi.mock('@/lib/crm/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/crm/access')>()),
  isCrmEnabledForOrg: () => true,
}))
vi.mock('@/components/announcement/AnnouncementBell', () => ({ AnnouncementBell: () => null }))
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 44,
    getVirtualItems: () => Array.from({ length: count }, (_, i) => ({ key: i, index: i, start: i * 44, size: 44 })),
    measureElement: () => {},
    measure: () => {},
  }),
}))

import { CrossAccountsClient } from '@/app/(internal)/[orgId]/crm/accounts/CrossAccountsClient'

const ORG = 'org-1'
let mine: Array<{ space_id: string; can_write: boolean }> = []
let holdMine: Promise<void> | null = null
let failMine = false

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function setup() {
  const mock = makeSupabaseMock((call) => {
    if (call.table === 'crm_space_access') {
      const rows = mine.map((r) => ({ ...r }))
      const hold = holdMine
      return (async () => {
        if (hold) await hold
        if (failMine) return { data: null, error: new Error('mine boom') }
        return { data: rows, error: null }
      })()
    }
    if (call.table === 'spaces') {
      const ids = (opArgs(call, 'in') ?? [])[1] as string[]
      return { data: ids.map((id) => ({ id, name: `営業${id}`, org_id: ORG, archived_at: null })), error: null }
    }
    if (call.table === 'crm_accounts') {
      const spaceId = (opArgs(call, 'eq') as string[])[1]
      return { data: [{ id: `a-${spaceId}`, space_id: spaceId, name: '株式会社ソレカラ', corporate_number: null, archived_at: null, updated_at: '2026-12-01T00:00:00Z' }], error: null }
    }
    return { data: [], error: null }
  })
  mocks.client = mock.client
}

function renderScreen() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } })
  return render(
    <QueryClientProvider client={qc}>
      <CrossAccountsClient orgId={ORG} />
    </QueryClientProvider>
  )
}

const NO_ACCESS = /権限がありません/
const CHECKING = '権限を確認しています…'
const FAILED = /最新の権限を確認できませんでした/

const reconnect = async () => {
  await act(async () => {
    onlineManager.setOnline(false)
  })
  await act(async () => {
    onlineManager.setOnline(true)
  })
}

describe('CrossAccountsClient × useCrmCrossAccounts — 権限の取得中の表示（codex 16 回目）', () => {
  beforeEach(() => {
    mine = []
    holdMine = null
    failMine = false
    onlineManager.setOnline(true)
    focusManager.setFocused(true)
  })

  it('権限 0 件の画面で再接続の自動の再取得が応答待ちの間は「権限を確認しています…」で、「権限がありません」は出ない。応答で切り替わる', async () => {
    setup()
    renderScreen()
    await screen.findByText(NO_ACCESS)

    // 応答の中身は、リクエストを出した時点で決まる（止めている間に変えても反映されない）
    mine = [{ space_id: 's1', can_write: false }]
    const gate = deferred()
    holdMine = gate.promise
    await reconnect()
    await screen.findByText(CHECKING)
    expect(screen.queryByText(NO_ACCESS)).toBeNull()

    holdMine = null
    gate.resolve()
    await screen.findByText('株式会社ソレカラ')
    expect(screen.queryByText(CHECKING)).toBeNull()
    expect(screen.queryByText(NO_ACCESS)).toBeNull()
  })

  it('前回の失敗の案内が出ている状態で、再接続の再取得が始まると失敗の案内は消えて確認中になる。応答で権限なしに戻る', async () => {
    setup()
    renderScreen()
    await screen.findByText(NO_ACCESS)
    failMine = true
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await screen.findByText(FAILED)
    failMine = false

    const gate = deferred()
    holdMine = gate.promise
    await reconnect()
    await screen.findByText(CHECKING)
    expect(screen.queryByText(FAILED)).toBeNull()
    expect(screen.queryByText(NO_ACCESS)).toBeNull()

    holdMine = null
    gate.resolve()
    await screen.findByText(NO_ACCESS)
    expect(screen.queryByText(CHECKING)).toBeNull()
    await waitFor(() => expect(screen.queryByText(FAILED)).toBeNull())
  })
})
