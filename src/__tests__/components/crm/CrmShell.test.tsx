import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { CrmShell } from '@/components/crm/CrmShell'

/**
 * 営業の枠（見出し + タブ + 権限の門番）。
 * チェックが無い人には「権限がありません」。確認中は中身を先に出す（取引先の読み込みを遅らせない）。
 */

const mockPerms = vi.fn()
const mockMine = vi.fn()

vi.mock('@/lib/hooks/useCrmPermissions', () => ({ useCrmPermissions: (...a: unknown[]) => mockPerms(...a) }))
vi.mock('@/lib/hooks/useCrmAccess', () => ({
  useCrmAccessMine: (...a: unknown[]) => mockMine(...a),
  selectMyAccess: (rows: Array<{ space_id: string; can_write: boolean }>, spaceId: string) => {
    const r = rows.find((x) => x.space_id === spaceId)
    return { canRead: !!r, canWrite: !!r?.can_write }
  },
}))
const mockPathname = vi.fn()
vi.mock('next/navigation', () => ({ usePathname: () => mockPathname() }))
vi.mock('@/components/announcement/AnnouncementBell', () => ({ AnnouncementBell: () => null }))
vi.mock('@/components/crm/CrmSearchBox', () => ({
  CrmSearchBox: ({ orgId, spaceId }: { orgId: string; spaceId: string }) => (
    <div data-testid="search-box">{`${orgId}/${spaceId}`}</div>
  ),
}))

const MESSAGE = '権限がありません（組織の管理者に依頼してください）'

function setup() {
  return render(
    <CrmShell orgId="o1" spaceId="s1">
      <div data-testid="child">中身</div>
    </CrmShell>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockPathname.mockReturnValue('/o1/project/s1/crm/accounts')
  mockPerms.mockReturnValue({ enabledForOrg: true, canManage: false, meId: 'u1' })
  mockMine.mockReturnValue({ rows: [{ space_id: 's1', can_write: false }], isPending: false, isLoadingError: false })
})

describe('CrmShell', () => {
  it('見出し「営業」と、タブをダッシュボード・ToDo・リード・商談・取引先・責任者の順で出す（リードは商談より前。2026-12-07 ユーザー指定。ダッシュボードは 12-11 に先頭へ）', () => {
    setup()
    expect(screen.getByRole('heading', { name: '営業' })).toBeInTheDocument()
    const tab = screen.getByRole('link', { name: '取引先' })
    expect(tab).toHaveAttribute('href', '/o1/project/s1/crm/accounts')
    expect(tab).toHaveAttribute('aria-current', 'page')
    const contacts = screen.getByRole('link', { name: '責任者' })
    expect(contacts).toHaveAttribute('href', '/o1/project/s1/crm/contacts')
    expect(contacts).not.toHaveAttribute('aria-current')
    const labels = within(screen.getByRole('navigation', { name: '営業のタブ' }))
      .getAllByRole('link')
      .map((a) => a.textContent)
    expect(labels).toEqual(['ダッシュボード', 'ToDo', 'リード', '商談', '取引先', '責任者'])
    expect(screen.getByRole('link', { name: 'ダッシュボード' })).toHaveAttribute('href', '/o1/project/s1/crm/dashboard')
    expect(screen.getByRole('link', { name: 'ToDo' })).toHaveAttribute('href', '/o1/project/s1/crm/todos')
    expect(screen.getByRole('link', { name: '商談' })).toHaveAttribute('href', '/o1/project/s1/crm/opportunities')
    expect(screen.getByRole('link', { name: 'リード' })).toHaveAttribute('href', '/o1/project/s1/crm/leads')
  })

  it('タブの行に検索欄を出す（チェックが無ければ出さない）', () => {
    setup()
    const nav = screen.getByRole('navigation', { name: '営業のタブ' })
    expect(within(nav).getByTestId('search-box')).toHaveTextContent('o1/s1')
  })

  it('チェックが無ければ検索欄も出さない', () => {
    mockMine.mockReturnValue({ rows: [], isPending: false, isLoadingError: false })
    setup()
    expect(screen.queryByTestId('search-box')).toBeNull()
  })

  it('チェックがあれば中身を出す', () => {
    setup()
    expect(screen.getByTestId('child')).toBeInTheDocument()
    expect(screen.queryByText(MESSAGE)).toBeNull()
  })

  it('チェックが無ければ、中身の代わりに「権限がありません」', () => {
    mockMine.mockReturnValue({ rows: [], isPending: false, isLoadingError: false })
    setup()
    expect(screen.getByText(MESSAGE)).toBeInTheDocument()
    expect(screen.queryByTestId('child')).toBeNull()
  })

  it('別の space のチェックだけでも「権限がありません」', () => {
    mockMine.mockReturnValue({ rows: [{ space_id: 'other', can_write: true }], isPending: false, isLoadingError: false })
    setup()
    expect(screen.getByText(MESSAGE)).toBeInTheDocument()
  })

  it('許可リストにない組織では「権限がありません」で、チェックを取りに行かない', () => {
    mockPerms.mockReturnValue({ enabledForOrg: false, canManage: false, meId: 'u1' })
    setup()
    expect(screen.getByText(MESSAGE)).toBeInTheDocument()
    expect(screen.queryByTestId('child')).toBeNull()
    expect(mockMine).toHaveBeenCalledWith('o1', { enabled: false })
  })

  it('チェックの確認中は中身を先に出す（取引先の読み込みを待たせない）', () => {
    mockMine.mockReturnValue({ rows: [], isPending: true, isLoadingError: false })
    setup()
    expect(screen.getByTestId('child')).toBeInTheDocument()
    expect(screen.queryByText(MESSAGE)).toBeNull()
  })

  it('確認に失敗したときも、断定せず中身を出す（本体の判定は DB）', () => {
    mockMine.mockReturnValue({ rows: [], isPending: false, isLoadingError: true })
    setup()
    expect(screen.getByTestId('child')).toBeInTheDocument()
  })

  describe('取り込みの入口', () => {
    const canWrite = () =>
      mockMine.mockReturnValue({ rows: [{ space_id: 's1', can_write: true }], isPending: false, isLoadingError: false })

    it('編集のチェックが無い人には出さない', () => {
      setup()
      expect(screen.queryByRole('link', { name: '取り込み' })).toBeNull()
    })

    it('編集のチェックがある人には、タブの右端に「取り込み」を出す', () => {
      canWrite()
      setup()
      const labels = within(screen.getByRole('navigation', { name: '営業のタブ' }))
        .getAllByRole('link')
        .map((a) => a.textContent)
      expect(labels).toEqual(['ダッシュボード', 'ToDo', 'リード', '商談', '取引先', '責任者', '取り込み'])
    })

    it.each([
      ['todos', 'Task'],
      ['opportunities', 'Opportunity'],
      ['leads', 'Lead'],
      ['accounts', 'Account'],
      ['contacts', 'Contact'],
    ])('今のタブが %s なら ?object=%s を付ける', (tab, object) => {
      canWrite()
      mockPathname.mockReturnValue(`/o1/project/s1/crm/${tab}`)
      setup()
      expect(screen.getByRole('link', { name: '取り込み' })).toHaveAttribute('href', `/o1/project/s1/crm/import?object=${object}`)
    })

    it('ダッシュボードでは、?object= を付けない（取り込む種類が決まらない）', () => {
      canWrite()
      mockPathname.mockReturnValue('/o1/project/s1/crm/dashboard')
      setup()
      expect(screen.getByRole('link', { name: '取り込み' })).toHaveAttribute('href', '/o1/project/s1/crm/import')
    })

    it('タブ以外（営業の最初のページなど）では、?object= を付けない', () => {
      canWrite()
      mockPathname.mockReturnValue('/o1/project/s1/crm')
      setup()
      expect(screen.getByRole('link', { name: '取り込み' })).toHaveAttribute('href', '/o1/project/s1/crm/import')
    })

    it('取り込みのページを開いているときは、どのタブもアクティブにならない（取り込みがアクティブ）', () => {
      canWrite()
      mockPathname.mockReturnValue('/o1/project/s1/crm/import')
      setup()
      const nav = within(screen.getByRole('navigation', { name: '営業のタブ' }))
      for (const name of ['ダッシュボード', 'ToDo', 'リード', '商談', '取引先', '責任者']) {
        expect(nav.getByRole('link', { name })).not.toHaveAttribute('aria-current')
      }
      const link = nav.getByRole('link', { name: '取り込み' })
      expect(link).toHaveAttribute('aria-current', 'page')
      // 取り込みのページの中では、今開いている種類を引き継がず、?object= は付けない
      expect(link).toHaveAttribute('href', '/o1/project/s1/crm/import')
    })
  })
})
