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
vi.mock('next/navigation', () => ({ usePathname: () => '/o1/project/s1/crm/accounts' }))
vi.mock('@/components/announcement/AnnouncementBell', () => ({ AnnouncementBell: () => null }))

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
  mockPerms.mockReturnValue({ enabledForOrg: true, canManage: false, meId: 'u1' })
  mockMine.mockReturnValue({ rows: [{ space_id: 's1', can_write: false }], isPending: false, isLoadingError: false })
})

describe('CrmShell', () => {
  it('見出し「営業」と、タブ（ToDo・商談・リード・取引先・責任者）を Portal の並びで出す', () => {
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
    expect(labels).toEqual(['ToDo', '商談', 'リード', '取引先', '責任者'])
    expect(screen.getByRole('link', { name: 'ToDo' })).toHaveAttribute('href', '/o1/project/s1/crm/todos')
    expect(screen.getByRole('link', { name: '商談' })).toHaveAttribute('href', '/o1/project/s1/crm/opportunities')
    expect(screen.getByRole('link', { name: 'リード' })).toHaveAttribute('href', '/o1/project/s1/crm/leads')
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
})
