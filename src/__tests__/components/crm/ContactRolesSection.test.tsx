import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { ContactRolesSection, type ContactRolesSectionData } from '@/components/crm/ContactRolesSection'
import type { CrmOpportunityContactRole } from '@/types/database'

/**
 * 商談の Inspector の「責任者」の節。行は「氏名 [役割] 主」。
 * 役割・主・外すはその場で直す（保存ボタンは無い）。見るだけの人には操作を出さない。
 */

function role(over: Partial<CrmOpportunityContactRole> & { id: string; contact_id: string }): CrmOpportunityContactRole {
  return {
    space_id: 's1',
    org_id: 'o1',
    sf_id: null,
    custom_fields: {},
    created_by: 'u1',
    updated_by: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    opportunity_id: 'p1',
    role: null,
    is_primary: false,
    ...over,
  }
}

const contacts = [
  { id: 'c1', name: '田中 太郎', account_id: 'a1' },
  { id: 'c2', name: '鈴木 花子', account_id: 'a1' },
  { id: 'c3', name: '佐藤 次郎', account_id: 'a1' },
  { id: 'c4', name: '別会社 一郎', account_id: 'a2' },
]

function setup(over: Partial<ContactRolesSectionData> = {}, props: { canEdit?: boolean; accountId?: string | null } = {}) {
  const handlers = {
    onAdd: vi.fn(),
    onSetRole: vi.fn(),
    onSetPrimary: vi.fn(),
    onRemove: vi.fn(),
    onOpenContact: vi.fn(),
  }
  const data: ContactRolesSectionData = {
    roles: [
      role({ id: 'r1', contact_id: 'c1', role: 'Evaluator' }),
      role({ id: 'r2', contact_id: 'c2', role: 'Decision Maker', is_primary: true }),
    ],
    contacts,
    ...handlers,
    ...over,
  }
  render(<ContactRolesSection {...data} accountId={props.accountId === undefined ? 'a1' : props.accountId} canEdit={props.canEdit ?? true} />)
  return handlers
}

describe('ContactRolesSection — 表示', () => {
  it('見出しに件数を出し、主を先頭に「氏名・役割・主」を並べる', () => {
    setup()
    expect(screen.getByRole('heading', { name: '責任者 (2)' })).toBeInTheDocument()
    const rows = screen.getAllByTestId(/^crm-contact-role-row-/)
    expect(rows.map((r) => r.getAttribute('data-testid'))).toEqual(['crm-contact-role-row-r2', 'crm-contact-role-row-r1'])
    expect(within(rows[0]).getByText('鈴木 花子')).toBeInTheDocument()
    expect(within(rows[0]).getByLabelText('鈴木 花子の役割')).toHaveValue('Decision Maker')
    expect(within(rows[0]).getByRole('button', { name: '鈴木 花子の主を外す' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(rows[1]).getByLabelText('田中 太郎の役割')).toHaveValue('Evaluator')
    expect(within(rows[1]).getByRole('button', { name: '田中 太郎を主にする' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('役割の選択肢は日本語の表示名。未設定の行は「役割なし」', () => {
    setup({ roles: [role({ id: 'r1', contact_id: 'c1' })] })
    const select = screen.getByLabelText('田中 太郎の役割')
    expect(select).toHaveValue('')
    expect(within(select).getByRole('option', { name: '役割なし' })).toBeInTheDocument()
    expect(within(select).getByRole('option', { name: '決裁者' })).toHaveValue('Decision Maker')
    expect(within(select).getAllByRole('option')).toHaveLength(9)
  })

  it('定数にない役割（SF から来た値など）は、そのまま選択肢に出して選んだ状態にする', () => {
    setup({ roles: [role({ id: 'r1', contact_id: 'c1', role: 'Champion' })] })
    const select = screen.getByLabelText('田中 太郎の役割')
    expect(select).toHaveValue('Champion')
    expect(within(select).getByRole('option', { name: 'Champion' })).toBeInTheDocument()
  })

  it('読み込み中は件数も「まだいません」も出さず、読み込み中と出す（0 人に見せない）', () => {
    setup({ roles: [], isPending: true })
    expect(screen.getByRole('heading', { name: '責任者' })).toBeInTheDocument()
    expect(screen.getByText('読み込み中…')).toBeInTheDocument()
    expect(screen.queryByText('責任者はまだいません')).toBeNull()
  })

  it('責任者がいなければ、その旨を出す', () => {
    setup({ roles: [] })
    expect(screen.getByRole('heading', { name: '責任者 (0)' })).toBeInTheDocument()
    expect(screen.getByText('責任者はまだいません')).toBeInTheDocument()
  })

  it('名簿に見つからない責任者は「（確認できない人）」と出す', () => {
    setup({ roles: [role({ id: 'r1', contact_id: 'c-gone' })] })
    expect(screen.getByText('（確認できない人）')).toBeInTheDocument()
  })

  it('名前を押すと、その責任者の Inspector を開く', () => {
    const h = setup()
    fireEvent.click(screen.getByRole('button', { name: '鈴木 花子' }))
    expect(h.onOpenContact).toHaveBeenCalledWith('c2')
  })
})

describe('ContactRolesSection — 編集', () => {
  it('役割を選び直すと、その場で保存を呼ぶ。「役割なし」は空文字', () => {
    const h = setup()
    fireEvent.change(screen.getByLabelText('田中 太郎の役割'), { target: { value: 'Influencer' } })
    expect(h.onSetRole).toHaveBeenCalledWith('r1', 'Influencer')
    fireEvent.change(screen.getByLabelText('田中 太郎の役割'), { target: { value: '' } })
    expect(h.onSetRole).toHaveBeenLastCalledWith('r1', '')
  })

  it('主でない行の「主」を押すと主にする。主の行の「主」を押すと外す', () => {
    const h = setup()
    fireEvent.click(screen.getByRole('button', { name: '田中 太郎を主にする' }))
    expect(h.onSetPrimary).toHaveBeenCalledWith('r1', true)
    fireEvent.click(screen.getByRole('button', { name: '鈴木 花子の主を外す' }))
    expect(h.onSetPrimary).toHaveBeenLastCalledWith('r2', false)
  })

  it('外すボタンで、その責任者を商談から外す', () => {
    const h = setup()
    fireEvent.click(screen.getByRole('button', { name: '田中 太郎を外す' }))
    expect(h.onRemove).toHaveBeenCalledWith('r1')
  })

  it('「＋」で同じ取引先の責任者から選ぶ。すでにいる人と別の取引先の人は出さない。選ぶとすぐ追加する', () => {
    const h = setup()
    expect(screen.queryByLabelText('追加する責任者')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '責任者を追加' }))
    const picker = screen.getByLabelText('追加する責任者')
    const names = within(picker).getAllByRole('option').map((o) => o.textContent)
    expect(names).toEqual(['選んでください', '佐藤 次郎'])
    fireEvent.change(picker, { target: { value: 'c3' } })
    expect(h.onAdd).toHaveBeenCalledWith('c3')
    // 選んだら選択欄は閉じる
    expect(screen.queryByLabelText('追加する責任者')).not.toBeInTheDocument()
  })

  it('Escape で選択欄を閉じる', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '責任者を追加' }))
    fireEvent.keyDown(screen.getByLabelText('追加する責任者'), { key: 'Escape' })
    expect(screen.queryByLabelText('追加する責任者')).not.toBeInTheDocument()
  })

  it('同じ取引先に追加できる人がいなければ、その旨を出す', () => {
    setup({ roles: [role({ id: 'r1', contact_id: 'c1' }), role({ id: 'r2', contact_id: 'c2' }), role({ id: 'r3', contact_id: 'c3' })] })
    fireEvent.click(screen.getByRole('button', { name: '責任者を追加' }))
    expect(screen.queryByLabelText('追加する責任者')).not.toBeInTheDocument()
    expect(screen.getByText('追加できる責任者がいません（取引先の責任者から選びます）')).toBeInTheDocument()
  })

  it('取引先が決まっていない商談では、取引先を決めるよう案内する', () => {
    setup({ roles: [] }, { accountId: null })
    fireEvent.click(screen.getByRole('button', { name: '責任者を追加' }))
    expect(screen.queryByLabelText('追加する責任者')).not.toBeInTheDocument()
    expect(screen.getByText('取引先を決めると、その取引先の責任者から選べます')).toBeInTheDocument()
  })
})

describe('ContactRolesSection — 見るだけの人', () => {
  it('追加・役割の選択・主の切り替え・外すを出さない。役割は文字で、主は印だけ出す', () => {
    setup({}, { canEdit: false })
    expect(screen.queryByRole('button', { name: '責任者を追加' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /を外す$/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /主にする$/ })).not.toBeInTheDocument()
    const primaryRow = screen.getByTestId('crm-contact-role-row-r2')
    expect(within(primaryRow).getByText('決裁者')).toBeInTheDocument()
    expect(within(primaryRow).getByText('主')).toBeInTheDocument()
    const otherRow = screen.getByTestId('crm-contact-role-row-r1')
    expect(within(otherRow).getByText('評価者')).toBeInTheDocument()
    expect(within(otherRow).queryByText('主')).not.toBeInTheDocument()
    // 名前は押せる（開くのは見るだけでもよい）
    expect(screen.getByRole('button', { name: '鈴木 花子' })).toBeInTheDocument()
  })
})
