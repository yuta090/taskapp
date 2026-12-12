import React, { useMemo, useState, type ReactNode } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useCrmInspector } from '@/components/crm/useCrmInspector'
import type { CrmAccount } from '@/types/database'

/**
 * 営業の右の Inspector をつなぐフック（useCrmInspector）。
 * - space の一覧が未取得でも取引先は開く。無限に描き直さない（useUserSpaces の空配列が毎回新しいと、effect が回り続けた）
 * - LeftNav の「取引先: 〇〇」から開く取引先が全件の一覧（上限 5,000 件）に無いときは、1 件だけ読んで開く
 * - 結んだプロジェクトの行は、DB に入るのを待つ間は外せない・作れたが結べなかったときは作らず結ぶだけにやり直せる
 */

const h = vi.hoisted(() => ({
  EMPTY: [] as never[],
  EMPTY_SET: new Set<string>(),
  EMPTY_MAP: new Map<string, string>(),
  // フックが返す関数は、毎回同じ参照にする（新しい関数を返すと、本物と違い Inspector の effect が回り続ける）
  noop: () => {},
  accounts: vi.fn(),
  accountById: vi.fn(),
  opportunities: vi.fn(),
  projects: vi.fn(),
  activities: { current: null as Record<string, unknown> | null },
  inspectorProps: { current: null as Record<string, unknown> | null },
}))

vi.mock('@/components/layout/AppShell', async () => {
  const React = await import('react')
  const Ctx = React.createContext<{ setInspector: (n: unknown) => void } | null>(null)
  return {
    InspectorTestContext: Ctx,
    useInspector: () => {
      const v = React.useContext(Ctx)
      if (!v) throw new Error('no provider')
      return v
    },
  }
})

vi.mock('@/components/crm/AccountInspector', () => ({
  AccountInspector: (p: Record<string, unknown> & { account: { name: string } }) => {
    h.inspectorProps.current = p
    return (
      <div data-testid="account-inspector" data-can-edit={String(p.canEdit)} data-can-delete={String(p.canDelete)}>
        {p.account.name}
      </div>
    )
  },
}))
vi.mock('@/components/crm/OpportunityInspector', () => ({
  OpportunityInspector: (p: Record<string, unknown> & { opportunity: { name: string } }) => {
    h.inspectorProps.current = p
    return <div data-testid="opportunity-inspector">{p.opportunity.name}</div>
  },
}))
vi.mock('@/components/crm/ContactInspector', () => ({ ContactInspector: () => null }))
vi.mock('@/components/crm/LeadInspector', () => ({ LeadInspector: () => null }))
vi.mock('@/components/crm/ActivityInspector', () => ({
  ActivityInspector: (p: { activity: { subject: string }; canEdit: boolean; canDelete: boolean }) => (
    <div data-testid="activity-inspector" data-can-edit={String(p.canEdit)} data-can-delete={String(p.canDelete)}>
      {p.activity.subject}
    </div>
  ),
}))
vi.mock('@/components/crm/offerNextTodo', () => ({ offerNextTodo: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

vi.mock('@/lib/hooks/useCrmPermissions', () => ({ useCrmPermissions: () => ({ meId: 'me', canManage: true }) }))
vi.mock('@/lib/hooks/useCrmAccess', () => ({
  useCrmAccessMine: () => ({ rows: [{ space_id: 'sales1', can_write: true }], isPending: false, isLoadingError: false }),
  selectMyAccess: (rows: Array<{ space_id: string; can_write: boolean }>, spaceId: string) => {
    const r = rows.find((x) => x.space_id === spaceId)
    return { canRead: !!r, canWrite: !!r?.can_write }
  },
}))
vi.mock('@/lib/hooks/useCrmAccounts', () => ({
  useCrmAccounts: (...a: unknown[]) => h.accounts(...a),
  useCrmAccountById: (...a: unknown[]) => h.accountById(...a),
}))
vi.mock('@/lib/hooks/useCrmContacts', () => ({
  useCrmContacts: () => ({ contacts: h.EMPTY, createContact: h.noop, updateContact: h.noop, deleteContact: h.noop }),
}))
vi.mock('@/lib/hooks/useCrmOpportunities', () => ({ useCrmOpportunities: (...a: unknown[]) => h.opportunities(...a) }))
vi.mock('@/lib/hooks/useCrmOpportunityContactRoles', () => ({
  useCrmOpportunityContactRoles: () => ({
    roles: h.EMPTY,
    isPending: false,
    addRole: h.noop,
    setRole: h.noop,
    setPrimary: h.noop,
    removeRole: h.noop,
  }),
}))
vi.mock('@/lib/hooks/useCrmOpportunityStages', () => ({ useCrmOpportunityStages: () => ({ stages: h.EMPTY }) }))
vi.mock('@/lib/hooks/useCrmLeads', () => ({
  useCrmLeads: () => ({ leads: h.EMPTY, convertedLeads: h.EMPTY, updateLead: h.noop, deleteLead: h.noop, convertLead: h.noop }),
}))
vi.mock('@/lib/hooks/useCrmLeadStatuses', () => ({ useCrmLeadStatuses: () => ({ statuses: h.EMPTY }) }))
vi.mock('@/lib/hooks/useCrmActivities', () => ({
  useCrmActivities: () => ({
    activities: h.EMPTY,
    openActivities: h.EMPTY,
    openPending: false,
    openLoadingError: false,
    openTruncated: false,
    createTodo: h.noop,
    createEvent: h.noop,
    updateActivity: h.noop,
    deleteActivity: h.noop,
    ...h.activities.current,
  }),
}))
vi.mock('@/lib/hooks/useCrmTaskStatuses', () => ({ useCrmTaskStatuses: () => ({ statuses: h.EMPTY, statusLabels: h.EMPTY_MAP }) }))
vi.mock('@/lib/hooks/useCrmOwners', () => ({ useCrmOwners: () => ({ owners: h.EMPTY }) }))
vi.mock('@/lib/hooks/useCrmCustomFieldDefs', () => ({ useCrmCustomFieldDefs: () => ({ defs: h.EMPTY, isPending: false }) }))
vi.mock('@/lib/hooks/useCrmCustomFieldValue', () => ({ useCrmCustomFieldValue: () => h.noop }))
vi.mock('@/lib/hooks/useCrmAccountProjects', () => ({ useCrmAccountProjects: (...a: unknown[]) => h.projects(...a) }))

// useUserSpaces は本物を使う（未取得の間の空配列が毎回新しいと描き直しが止まらない、という穴をここで確かめる）
vi.mock('@/lib/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: { id: 'me' }, loading: false, error: null }) }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    // space の一覧の取得は返事が来ない（未取得のまま）
    from: () => ({ select: () => ({ eq: () => new Promise(() => {}) }) }),
  }),
}))

import * as AppShellMock from '@/components/layout/AppShell'
const InspectorTestContext = (AppShellMock as unknown as { InspectorTestContext: React.Context<{ setInspector: (n: unknown) => void } | null> })
  .InspectorTestContext

function account(over: Partial<CrmAccount> & { id: string }): CrmAccount {
  return { space_id: 'sales1', org_id: 'org1', name: '取引先', archived_at: null, custom_fields: {}, ...over } as CrmAccount
}

function projectsResult(over: Record<string, unknown> = {}) {
  return {
    links: h.EMPTY,
    pendingIds: h.EMPTY_SET,
    isPending: false,
    isLoadingError: false,
    refetch: vi.fn(),
    isCheckingCandidates: false,
    isCandidatesCheckFailed: false,
    recheckCandidates: vi.fn(),
    linkProject: vi.fn(),
    unlinkProject: vi.fn(),
    createProjectAndLink: vi.fn(),
    ...over,
  }
}

function accountsResult(rows: CrmAccount[], over: Record<string, unknown> = {}) {
  return {
    accounts: rows,
    isPending: false,
    updateAccount: vi.fn(),
    archiveAccount: vi.fn(),
    deleteAccount: vi.fn(),
    ...over,
  }
}

function Hook({ selection }: { selection: { kind: 'account' | 'opportunity'; id: string } | null }) {
  useCrmInspector({ orgId: 'org1', spaceId: 'sales1', selection, onClose: () => {} })
  return null
}

function Harness({ selection }: { selection: { kind: 'account' | 'opportunity'; id: string } | null }) {
  const [node, setNode] = useState<ReactNode>(null)
  const value = useMemo(() => ({ setInspector: setNode as (n: unknown) => void }), [])
  return (
    <InspectorTestContext.Provider value={value}>
      <Hook selection={selection} />
      <div data-testid="pane">{node}</div>
    </InspectorTestContext.Provider>
  )
}

function renderHarness(selection: { kind: 'account' | 'opportunity'; id: string } | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <Harness selection={selection} />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  h.inspectorProps.current = null
  h.activities.current = null
  h.accounts.mockReturnValue(accountsResult([account({ id: 'acc1', name: '株式会社A' })]))
  h.accountById.mockReturnValue({ account: null, isPending: false })
  h.opportunities.mockReturnValue({
    opportunities: h.EMPTY,
    createOpportunity: vi.fn(),
    updateOpportunity: vi.fn(),
    deleteOpportunity: vi.fn(),
  })
  h.projects.mockReturnValue(projectsResult())
})

describe('useCrmInspector — space の一覧が未取得のとき', () => {
  it('取引先を開ける。描き直しが止まらなくならない', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    renderHarness({ kind: 'account', id: 'acc1' })
    expect(await screen.findByTestId('account-inspector')).toHaveTextContent('株式会社A')
    // 描き直しが止まらないと React が "Maximum update depth exceeded" を出す
    expect(errors.mock.calls.some((c) => String(c[0]).includes('Maximum update depth'))).toBe(false)
    errors.mockRestore()
  })
})

describe('useCrmInspector — 一覧（上限 5,000 件）に無い取引先', () => {
  it('一覧が読めたあと、その取引先が無ければ、営業の space と id で 1 件読み、読み取り専用で開く', async () => {
    h.accounts.mockReturnValue(accountsResult([account({ id: 'other' })]))
    const far = { account: account({ id: 'far', name: '一覧の外の取引先' }), isPending: false }
    const none = { account: null, isPending: false }
    h.accountById.mockImplementation((_space: string, id: string) => (id === 'far' ? far : none))
    renderHarness({ kind: 'account', id: 'far' })
    const pane = await screen.findByTestId('account-inspector')
    expect(pane).toHaveTextContent('一覧の外の取引先')
    expect(pane).toHaveAttribute('data-can-edit', 'false')
    expect(pane).toHaveAttribute('data-can-delete', 'false')
    expect(h.accountById).toHaveBeenCalledWith('sales1', 'far')
  })

  it('一覧にある取引先は、1 件読みに行かない（id を空で呼ぶ）。編集もできる', async () => {
    renderHarness({ kind: 'account', id: 'acc1' })
    const pane = await screen.findByTestId('account-inspector')
    expect(pane).toHaveAttribute('data-can-edit', 'true')
    expect(h.accountById.mock.calls.every((c) => c[1] === '')).toBe(true)
  })

  it('一覧がまだ読み込み中の間は、1 件読みに行かない（一覧に入っているかもしれない）', async () => {
    h.accounts.mockReturnValue(accountsResult([], { isPending: true }))
    renderHarness({ kind: 'account', id: 'far' })
    await act(async () => {})
    expect(h.accountById.mock.calls.every((c) => c[1] === '')).toBe(true)
    expect(screen.queryByTestId('account-inspector')).toBeNull()
  })

  it('1 件読んでも無ければ（権限が無い・消えた）、何も開かない', async () => {
    h.accounts.mockReturnValue(accountsResult([account({ id: 'other' })]))
    renderHarness({ kind: 'account', id: 'gone' })
    await act(async () => {})
    expect(h.accountById).toHaveBeenCalledWith('sales1', 'gone')
    expect(screen.queryByTestId('account-inspector')).toBeNull()
  })
})

describe('useCrmInspector — 結んだプロジェクトの行・作って結ぶ', () => {
  const link = (id: string, projectSpaceId = 'p1') => ({ id, space_id: 'sales1', account_id: 'acc1', project_space_id: projectSpaceId })

  it('DB に入るのを待っている結びつきは、行に pending を付ける（外せない）', async () => {
    h.projects.mockReturnValue(projectsResult({ links: [link('l1'), link('l2', 'p2')], pendingIds: new Set(['l2']) }))
    renderHarness({ kind: 'account', id: 'acc1' })
    await screen.findByTestId('account-inspector')
    const items = (h.inspectorProps.current as { projectsSection: { items: Array<{ id: string; pending?: boolean }> } }).projectsSection.items
    expect(items.map((i) => [i.id, !!i.pending])).toEqual([
      ['l1', false],
      ['l2', true],
    ])
  })

  describe('商談の「プロジェクトを作る」', () => {
    const opp = { id: 'o1', name: '導入の商談', account_id: 'acc1', custom_fields: {} }

    function createOf() {
      return (
        h.inspectorProps.current as {
          projectsSection: {
            create: {
              disabledReason: string | null
              relinkPending?: boolean
              getRelink?: () => { id: string; name: string } | null
              onDiscard: () => void
              onRecheck?: () => void
              onCreate: (
                name: string,
                resume?: { id: string; name: string }
              ) => Promise<null | string | { message: string; created: { id: string; name: string } }>
            }
          }
        }
      ).projectsSection.create
    }

    beforeEach(() => {
      h.opportunities.mockReturnValue({
        opportunities: [opp],
        createOpportunity: vi.fn(),
        updateOpportunity: vi.fn(),
        deleteOpportunity: vi.fn(),
      })
    })

    it('作って結べたら null', async () => {
      const createProjectAndLink = vi.fn(async () => ({ ok: true as const, project: { id: 'p9', name: '導入' } }))
      h.projects.mockReturnValue(projectsResult({ createProjectAndLink }))
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')
      await expect(createOf().onCreate('導入')).resolves.toBeNull()
      expect(createProjectAndLink).toHaveBeenCalledWith('導入', undefined)
    })

    it('候補を確認している間は、作れない理由を渡す。確認できたら理由は消える', async () => {
      h.projects.mockReturnValue(projectsResult({ isCheckingCandidates: true }))
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')
      expect(createOf().disabledReason).toContain('候補を確認しています')
    })

    it('結んだプロジェクトの一覧の取得に失敗したときは、失敗の印と再読み込みの操作を渡す。押すと refetch を呼ぶ', async () => {
      const refetch = vi.fn()
      h.projects.mockReturnValue(projectsResult({ isLoadingError: true, refetch }))
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')
      const section = (h.inspectorProps.current as { projectsSection: { isLoadingError?: boolean; onReload?: () => void } }).projectsSection
      expect(section.isLoadingError).toBe(true)
      section.onReload?.()
      expect(refetch).toHaveBeenCalledTimes(1)
    })

    it('取得に失敗していなければ、失敗の印は立てない', async () => {
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')
      const section = (h.inspectorProps.current as { projectsSection: { isLoadingError?: boolean } }).projectsSection
      expect(section.isLoadingError).toBeFalsy()
    })

    it('確認の取得に失敗したときは、失敗の理由と「もう一度確認する」の操作を渡す。押すと recheckCandidates を呼ぶ', async () => {
      const recheckCandidates = vi.fn()
      h.projects.mockReturnValue(projectsResult({ isCheckingCandidates: true, isCandidatesCheckFailed: true, recheckCandidates }))
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')
      expect(createOf().disabledReason).toContain('確認できませんでした')
      createOf().onRecheck?.()
      expect(recheckCandidates).toHaveBeenCalledTimes(1)
    })

    it('確認の最中（失敗していない）は、やり直しの操作を渡さない', async () => {
      h.projects.mockReturnValue(projectsResult({ isCheckingCandidates: true }))
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')
      expect(createOf().onRecheck).toBeUndefined()
    })

    it('候補を確認していなければ、作れない理由は無い', async () => {
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')
      expect(createOf().disabledReason).toBeNull()
    })

    it('作れなかったときは文だけ返す', async () => {
      const createProjectAndLink = vi.fn(async () => ({ ok: false as const, message: '作れませんでした' }))
      h.projects.mockReturnValue(projectsResult({ createProjectAndLink }))
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')
      await expect(createOf().onCreate('導入')).resolves.toBe('作れませんでした')
    })

    it('作れたが結べなかったときは、文と作ったプロジェクトを返す。結び直しは、そのプロジェクトを渡して結ぶだけ', async () => {
      const created = { id: 'p9', name: '導入' }
      const createProjectAndLink = vi
        .fn()
        .mockResolvedValueOnce({ ok: false, message: '結べませんでした', createdProject: created })
        .mockResolvedValueOnce({ ok: true, project: created })
      h.projects.mockReturnValue(projectsResult({ createProjectAndLink }))
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')

      await expect(createOf().onCreate('導入')).resolves.toEqual({ message: '結べませんでした', created })
      await expect(createOf().onCreate('導入', created)).resolves.toBeNull()
      expect(createProjectAndLink).toHaveBeenLastCalledWith('導入', created)
    })

    it('結び直しが DB に断られたときは、その理由の文を返す。取りやめは discardUnlinked を呼ぶ', async () => {
      const created = { id: 'p9', name: '導入' }
      const discardUnlinked = vi.fn()
      const createProjectAndLink = vi.fn().mockResolvedValue({ ok: false, message: '結べませんでした', createdProject: created, linkRejected: true, linkRejectedCode: '23503' })
      h.projects.mockReturnValue(projectsResult({ createProjectAndLink, discardUnlinked }))
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')

      const out = await createOf().onCreate('導入', created)
      expect(out).toMatchObject({ created, message: expect.stringContaining('メンバーでなくなった') })
      createOf().onDiscard()
      expect(discardUnlinked).toHaveBeenCalledTimes(1)
    })

    it('42501 で断られたときは、権限を確認する案内を返す（新規作成へ誘導しない）', async () => {
      const created = { id: 'p9', name: '導入' }
      const createProjectAndLink = vi.fn().mockResolvedValue({ ok: false, message: '結べませんでした', createdProject: created, linkRejected: true, linkRejectedCode: '42501' })
      h.projects.mockReturnValue(projectsResult({ createProjectAndLink }))
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')

      const out = await createOf().onCreate('導入', created)
      expect(out).toMatchObject({ created, message: expect.stringContaining('営業 space の編集権限、二要素認証を確認') })
      expect((out as { message: string }).message).not.toContain('新しく作れ')
    })

    it('結び直しの記録の今の値を読む関数（getRelink）を画面へ渡す', async () => {
      const readUnlinkedProject = vi.fn().mockReturnValue({ id: 'p9', name: '導入' })
      h.projects.mockReturnValue(projectsResult({ readUnlinkedProject }))
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')
      expect(createOf().getRelink?.()).toEqual({ id: 'p9', name: '導入' })
      expect(readUnlinkedProject).toHaveBeenCalled()
    })

    it('結び直しの応答待ち（isRelinking）の間は、画面へ relinkPending を渡す', async () => {
      h.projects.mockReturnValue(projectsResult({ isRelinking: true, unlinkedProject: { id: 'p9', name: '導入' } }))
      renderHarness({ kind: 'opportunity', id: 'o1' })
      await screen.findByTestId('opportunity-inspector')
      expect(createOf().relinkPending).toBe(true)
    })
  })
})

describe('useCrmInspector — 何も選んでいないとき', () => {
  it('何も出さない', async () => {
    renderHarness(null)
    await waitFor(() => expect(screen.getByTestId('pane')).toBeEmptyDOMElement())
  })
})

describe('useCrmInspector — 作った活動を開く', () => {
  const opp = { id: 'o1', name: '商談A', account_id: null } as never

  beforeEach(() => {
    h.opportunities.mockReturnValue({
      opportunities: [opp],
      createOpportunity: vi.fn(),
      updateOpportunity: vi.fn(),
      deleteOpportunity: vi.fn(),
    })
  })

  it('保存できた行動は、一覧の取り直しが失敗して一覧に無くても、右のパネルに出したままにする', async () => {
    const saved = { id: 'ev1', sobject: 'Event', subject: '打合せ', what_opportunity_id: 'o1', is_closed: false, custom_fields: {} }
    const createEvent = vi.fn(async () => saved)
    // 全件の一覧は読み込めず（取り直しも失敗）、未完了の一覧にも行動は入らない
    h.activities.current = { createEvent, isPending: false, isLoadingError: true }
    renderHarness({ kind: 'opportunity', id: 'o1' })
    await screen.findByTestId('opportunity-inspector')
    const section = (h.inspectorProps.current as { activitySection: { onCreateEvent: (s: string) => Promise<void> } }).activitySection
    await act(async () => {
      await section.onCreateEvent('打合せ')
    })
    const pane = await screen.findByTestId('activity-inspector')
    expect(pane).toHaveTextContent('打合せ')
    // 一覧に無い行は直しても DB へ送られない（updateActivity は一覧の行を元に書く）ので、読むだけにする
    expect(pane).toHaveAttribute('data-can-edit', 'false')
    expect(pane).toHaveAttribute('data-can-delete', 'false')
  })
})
