import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { AccountInspector } from '@/components/crm/AccountInspector'
import { todo } from './activityFixtures'
import type { CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import type { CrmAccount, CrmContact, CrmOpportunity } from '@/types/database'

/**
 * 取引先の Inspector。編集できる人は項目をその場で直す（保存ボタンは無い・外れたら保存）。
 * 見るだけの人には入力欄を出さない。削除は付けられる人 かつ 編集できる人だけ（モーダルにしない）。
 */

const account: CrmAccount = {
  id: 'a1',
  space_id: 's1',
  org_id: 'o1',
  sf_id: null,
  custom_fields: {},
  created_by: 'u1',
  updated_by: 'u1',
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  name: '株式会社A',
  name_kana: 'カブシキガイシャエー',
  type: '顧客',
  industry: 'IT',
  rating: null,
  phone: '03-1234-5678',
  phone_digits: '0312345678',
  website: null,
  account_number: '0012',
  account_source: null,
  corporate_number: null,
  annual_revenue: null,
  number_of_employees: null,
  parent_id: null,
  billing_postal_code: null,
  billing_state: null,
  billing_city: null,
  billing_street: null,
  billing_country: null,
  description: '',
  owner_id: 'u-yamada',
  archived_at: null,
}

const owners = [
  { id: 'u-me', name: '田中' },
  { id: 'u-yamada', name: '山田' },
]

const handlers = {
  onUpdate: vi.fn(),
  onArchive: vi.fn(),
  onDelete: vi.fn(),
  onClose: vi.fn(),
}

function setup(over: Partial<React.ComponentProps<typeof AccountInspector>> = {}) {
  return render(
    <AccountInspector account={account} owners={owners} canEdit canDelete={false} {...handlers} {...over} />
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  handlers.onUpdate.mockResolvedValue(undefined)
  handlers.onArchive.mockResolvedValue(undefined)
  handlers.onDelete.mockResolvedValue(undefined)
})

describe('AccountInspector — 編集できる人', () => {
  it('項目を入力欄で出す', () => {
    setup()
    expect(screen.getByLabelText('取引先名')).toHaveValue('株式会社A')
    expect(screen.getByLabelText('フリガナ')).toHaveValue('カブシキガイシャエー')
    expect(screen.getByLabelText('電話')).toHaveValue('03-1234-5678')
    expect(screen.getByLabelText('担当')).toHaveValue('u-yamada')
    expect(screen.getByLabelText('種別')).toHaveValue('顧客')
    expect(screen.getByLabelText('業種')).toHaveValue('IT')
    expect(screen.getByLabelText('法人番号')).toHaveValue('')
    expect(screen.getByLabelText('説明')).toBeInTheDocument()
  })

  it('保存ボタンは無い', () => {
    setup()
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull()
  })

  it('入力欄から外れたとき、変えた項目だけを保存する', () => {
    setup()
    const input = screen.getByLabelText('電話')
    fireEvent.change(input, { target: { value: '06-0000-1111' } })
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    fireEvent.blur(input)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ phone: '06-0000-1111' })
  })

  it('変えていなければ保存しない', () => {
    setup()
    fireEvent.blur(screen.getByLabelText('電話'))
    expect(handlers.onUpdate).not.toHaveBeenCalled()
  })

  it('Enter で確定する（外れたのと同じ）', () => {
    setup()
    const input = screen.getByLabelText('業種')
    fireEvent.change(input, { target: { value: '製造' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(handlers.onUpdate).toHaveBeenCalledWith({ industry: '製造' })
  })

  it('空にした項目は null で保存する', () => {
    setup()
    const input = screen.getByLabelText('種別')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ type: null })
  })

  it('取引先名は空にできない（元に戻して保存しない）', () => {
    setup()
    const input = screen.getByLabelText('取引先名')
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.blur(input)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    expect(input).toHaveValue('株式会社A')
  })

  it('法人番号は 13 桁の数字だけ。違うときは保存せず、ひとこと出す', () => {
    setup()
    const input = screen.getByLabelText('法人番号')
    fireEvent.change(input, { target: { value: '123' } })
    fireEvent.blur(input)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    expect(screen.getByText('法人番号は 13 桁の数字で入力してください')).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '1234567890123' } })
    fireEvent.blur(input)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ corporate_number: '1234567890123' })
  })

  it('担当を選ぶと、その場で保存する', () => {
    setup()
    fireEvent.change(screen.getByLabelText('担当'), { target: { value: 'u-me' } })
    expect(handlers.onUpdate).toHaveBeenCalledWith({ owner_id: 'u-me' })
  })

  it('担当を「未設定」にできる', () => {
    setup()
    fireEvent.change(screen.getByLabelText('担当'), { target: { value: '' } })
    expect(handlers.onUpdate).toHaveBeenCalledWith({ owner_id: null })
  })

  it('一覧にいない担当者（社内でなくなった人）でも、いまの担当として選択肢に残す', () => {
    setup({ account: { ...account, owner_id: 'u-gone' } })
    expect(screen.getByLabelText('担当')).toHaveValue('u-gone')
  })

  it('アーカイブを押すと onArchive(true)。アーカイブ済みなら「アーカイブを解除」', () => {
    const { rerender } = setup()
    fireEvent.click(screen.getByRole('button', { name: 'アーカイブ' }))
    expect(handlers.onArchive).toHaveBeenCalledWith(true)

    rerender(
      <AccountInspector
        account={{ ...account, archived_at: '2026-12-02T00:00:00Z' }}
        owners={owners}
        canEdit
        canDelete={false}
        {...handlers}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'アーカイブを解除' }))
    expect(handlers.onArchive).toHaveBeenLastCalledWith(false)
  })

  it('閉じるボタンで onClose', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }))
    expect(handlers.onClose).toHaveBeenCalled()
  })
})

describe('AccountInspector — 見るだけの人', () => {
  it('入力欄・選択欄・ボタンを出さず、値を文字で見せる', () => {
    setup({ canEdit: false })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'アーカイブ' })).toBeNull()
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
    expect(screen.getByText('株式会社A', { selector: 'p' })).toBeInTheDocument()
    expect(screen.getByText('03-1234-5678')).toBeInTheDocument()
    expect(screen.getByText('山田')).toBeInTheDocument()
  })

  it('閉じるボタンは出る', () => {
    setup({ canEdit: false })
    expect(screen.getByRole('button', { name: '閉じる' })).toBeInTheDocument()
  })
})

describe('AccountInspector — 削除', () => {
  it('付けられる人でなければ出ない', () => {
    setup({ canDelete: false })
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
  })

  it('編集できない人には、付けられる人でも出ない', () => {
    setup({ canEdit: false, canDelete: true })
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
  })

  it('押すと、その場でひとこと確かめる（モーダルにしない）。「削除する」で消す', () => {
    setup({ canDelete: true })
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    expect(handlers.onDelete).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText(/元に戻せません/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '削除する' }))
    expect(handlers.onDelete).toHaveBeenCalledTimes(1)
  })

  it('「やめる」で閉じる', () => {
    setup({ canDelete: true })
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
    expect(handlers.onDelete).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '削除する' })).toBeNull()
  })
})

function con(over: Partial<CrmContact> & { id: string; name: string }): CrmContact {
  return {
    space_id: 's1',
    org_id: 'o1',
    sf_id: null,
    custom_fields: {},
    created_by: 'u1',
    updated_by: null,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    account_id: 'a1',
    last_name: over.name,
    first_name: null,
    last_name_kana: null,
    first_name_kana: null,
    title: null,
    department: null,
    email: null,
    phone: null,
    mobile_phone: null,
    phone_digits: ' ',
    lead_source: null,
    description: '',
    owner_id: null,
    ...over,
  }
}

const contactHandlers = { onOpenContact: vi.fn(), onCreateContact: vi.fn() }

describe('AccountInspector — 責任者の節', () => {
  beforeEach(() => {
    contactHandlers.onOpenContact.mockReset()
    contactHandlers.onCreateContact.mockReset().mockResolvedValue(undefined)
  })

  const withContacts = (over: Partial<React.ComponentProps<typeof AccountInspector>> = {}) =>
    setup({
      contacts: [con({ id: 'c1', name: '田中 太郎', title: '部長' }), con({ id: 'c2', name: '佐藤 花子' })],
      ...contactHandlers,
      ...over,
    })

  it('「責任者 (N)」の見出しと、行（名前・役職）を出す', () => {
    withContacts()
    const section = screen.getByRole('region', { name: '責任者' })
    expect(within(section).getByText('責任者 (2)')).toBeInTheDocument()
    expect(within(section).getByRole('button', { name: /田中 太郎/ })).toHaveTextContent('部長')
    expect(within(section).getByRole('button', { name: /佐藤 花子/ })).toBeInTheDocument()
  })

  it('責任者がいなくても節は出る（0 件）', () => {
    setup({ contacts: [], ...contactHandlers })
    expect(screen.getByText('責任者 (0)')).toBeInTheDocument()
    expect(screen.getByText('責任者はまだいません')).toBeInTheDocument()
  })

  it('行を押すと、その責任者へ移る', () => {
    withContacts()
    fireEvent.click(screen.getByRole('button', { name: /佐藤 花子/ }))
    expect(contactHandlers.onOpenContact).toHaveBeenCalledWith('c2')
  })

  it('[+] を押すと、姓を入れる 1 行が出る。Enter でこの取引先の責任者として作る', () => {
    withContacts()
    fireEvent.click(screen.getByRole('button', { name: '責任者を追加' }))
    const input = screen.getByRole('textbox', { name: '責任者の姓' })
    fireEvent.change(input, { target: { value: '  鈴木 ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(contactHandlers.onCreateContact).toHaveBeenCalledWith('鈴木')
  })

  it('空のまま Enter・日本語の変換確定の Enter では作らない。Escape で閉じる', () => {
    withContacts()
    fireEvent.click(screen.getByRole('button', { name: '責任者を追加' }))
    const input = screen.getByRole('textbox', { name: '責任者の姓' })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.change(input, { target: { value: 'すずき' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(contactHandlers.onCreateContact).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: '責任者の姓' })).toBeNull()
  })

  it('見るだけの人には [+] を出さない（行は押せる）', () => {
    withContacts({ canEdit: false })
    expect(screen.queryByRole('button', { name: '責任者を追加' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /田中 太郎/ }))
    expect(contactHandlers.onOpenContact).toHaveBeenCalledWith('c1')
  })

  it('責任者がいる取引先を消すときは、責任者も一緒に消えると伝える', () => {
    withContacts({ canDelete: true })
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    expect(screen.getByText(/責任者 2 人も一緒に消えます/)).toBeInTheDocument()
  })

  it('責任者がいなければ、その一文は出さない', () => {
    setup({ contacts: [], canDelete: true, ...contactHandlers })
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    expect(screen.queryByText(/一緒に消えます/)).toBeNull()
  })
})

function opp(over: Partial<CrmOpportunity> & { id: string; name: string }): CrmOpportunity {
  return {
    space_id: 's1',
    org_id: 'o1',
    sf_id: null,
    custom_fields: {},
    created_by: 'u1',
    updated_by: 'u1',
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    account_id: 'a1',
    stage_name: 'quote',
    amount: null,
    close_date: '2026-12-20',
    probability: 50,
    forecast_category: 'Pipeline',
    is_closed: false,
    is_won: false,
    type: null,
    lead_source: null,
    next_step: null,
    description: '',
    owner_id: null,
    ...over,
  }
}

const oppHandlers = { onOpenOpportunity: vi.fn(), onCreateOpportunity: vi.fn() }
const stageLabels = new Map([['quote', '見積提出']])

describe('AccountInspector — 商談の節', () => {
  beforeEach(() => {
    oppHandlers.onOpenOpportunity.mockReset()
    oppHandlers.onCreateOpportunity.mockReset().mockResolvedValue(undefined)
  })

  const withOpps = (over: Partial<React.ComponentProps<typeof AccountInspector>> = {}) =>
    setup({
      opportunities: [opp({ id: 'p1', name: '基幹刷新', amount: 3000000 }), opp({ id: 'p2', name: '保守契約', stage_name: 'unknown' })],
      stageLabels,
      ...oppHandlers,
      ...over,
    })

  it('「商談 (N)」の見出しと、行（商談名・フェーズ・金額）を出す。フェーズは表示名で出す', () => {
    withOpps()
    const section = screen.getByRole('region', { name: '商談' })
    expect(within(section).getByText('商談 (2)')).toBeInTheDocument()
    const row = within(section).getByRole('button', { name: /基幹刷新/ })
    expect(row).toHaveTextContent('見積提出')
    expect(row).toHaveTextContent('¥3,000,000')
    // 表示名が分からないフェーズは、そのままの名前で出す
    expect(within(section).getByRole('button', { name: /保守契約/ })).toHaveTextContent('unknown')
  })

  it('商談がなくても節は出る（0 件）', () => {
    setup({ opportunities: [], ...oppHandlers })
    expect(screen.getByText('商談 (0)')).toBeInTheDocument()
    expect(screen.getByText('商談はまだありません')).toBeInTheDocument()
  })

  it('行を押すと、その商談へ移る', () => {
    withOpps()
    fireEvent.click(screen.getByRole('button', { name: /保守契約/ }))
    expect(oppHandlers.onOpenOpportunity).toHaveBeenCalledWith('p2')
  })

  it('[+] を押すと、商談名を入れる 1 行が出る。Enter でこの取引先の商談として作る', () => {
    withOpps()
    fireEvent.click(screen.getByRole('button', { name: '商談を追加' }))
    const input = screen.getByRole('textbox', { name: '商談名' })
    fireEvent.change(input, { target: { value: '  新規の商談 ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(oppHandlers.onCreateOpportunity).toHaveBeenCalledWith('新規の商談')
    expect(screen.queryByRole('textbox', { name: '商談名' })).toBeNull()
  })

  it('空のまま Enter・日本語の変換確定の Enter では作らない。Escape で閉じる', () => {
    withOpps()
    fireEvent.click(screen.getByRole('button', { name: '商談を追加' }))
    const input = screen.getByRole('textbox', { name: '商談名' })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.change(input, { target: { value: 'しょうだん' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(oppHandlers.onCreateOpportunity).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: '商談名' })).toBeNull()
  })

  it('見るだけの人には [+] を出さない（行は押せる）', () => {
    withOpps({ canEdit: false })
    expect(screen.queryByRole('button', { name: '商談を追加' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /基幹刷新/ }))
    expect(oppHandlers.onOpenOpportunity).toHaveBeenCalledWith('p1')
  })

  it('商談がある取引先は消せない。理由を伝え、「削除する」は出さない', () => {
    withOpps({ canDelete: true })
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    expect(screen.getByText(/商談が 2 件あるため削除できません/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '削除する' })).toBeNull()
    expect(screen.getByRole('button', { name: 'やめる' })).toBeInTheDocument()
  })

  it('商談が無ければ、これまでどおり削除できる', () => {
    setup({ opportunities: [], canDelete: true, ...oppHandlers })
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    expect(screen.queryByText(/削除できません/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '削除する' }))
    expect(handlers.onDelete).toHaveBeenCalled()
  })
})

describe('AccountInspector — 戻り先', () => {
  it('責任者から開いたときは、先頭に「← 田中 太郎」を出し、押すと戻る', () => {
    const onBack = vi.fn()
    setup({ back: { label: '田中 太郎', onBack } })
    fireEvent.click(screen.getByRole('button', { name: '← 田中 太郎' }))
    expect(onBack).toHaveBeenCalled()
  })

  it('戻り先が無ければ出さない', () => {
    setup()
    expect(screen.queryByRole('button', { name: /^←/ })).toBeNull()
  })
})

describe('AccountInspector — 活動の節', () => {
  const activitySection = (over: Record<string, unknown> = {}) => ({
    activities: [todo({ id: 't1', subject: '見積もりを送る' })],
    statusLabels: new Map([['not_started', '未着手']]),
    onOpen: vi.fn(),
    onCreate: vi.fn(),
    onCreateEvent: vi.fn(),
    ...over,
  })

  it('activitySection を渡すと「活動」の節を出し、行を押すと開く・「活動を記録」で作る', () => {
    const section = activitySection()
    setup({ activitySection: section })
    fireEvent.click(screen.getByTestId('crm-activity-row-t1'))
    expect(section.onOpen).toHaveBeenCalledWith('t1')
    fireEvent.click(screen.getByRole('button', { name: '活動を記録' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'ToDo' }))
    const input = screen.getByLabelText('ToDo の件名')
    fireEvent.change(input, { target: { value: '電話する' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(section.onCreate).toHaveBeenCalledWith('電話する')
  })

  it('渡さなければ節を出さない', () => {
    setup()
    expect(screen.queryByRole('region', { name: '活動' })).toBeNull()
  })

  it('見るだけの人には「活動を記録」を出さない', () => {
    setup({ activitySection: activitySection(), canEdit: false })
    expect(screen.getByRole('region', { name: '活動' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '活動を記録' })).toBeNull()
  })
})

const customFieldsSection = (): CustomFieldsSectionData => ({
  defs: [{ id: 'd1', api_name: 'Rank__c', label: 'ランク', data_type: 'text', picklist_values: [], sort_order: 1 }],
  values: { Rank__c: 'A' },
  canManage: false,
  settingsHref: '/o1/project/s1/settings',
  onSave: vi.fn().mockResolvedValue(null),
})

describe('AccountInspector — その他の項目', () => {
  it('渡すと、カスタム項目を入力欄で出す。渡さなければ出さない', () => {
    const { unmount } = setup({ customFieldsSection: customFieldsSection() })
    expect(screen.getByLabelText('ランク')).toHaveValue('A')
    unmount()
    setup()
    expect(screen.queryByRole('region', { name: 'その他の項目' })).toBeNull()
  })
})

describe('AccountInspector — プロジェクト', () => {
  const projectsSection = () => ({
    items: [{ id: 'l1', name: '開発 A', href: '/o1/project/p1' }],
    candidates: [{ id: 'p2', name: '保守 B' }],
    onLink: vi.fn().mockResolvedValue(undefined),
    onUnlink: vi.fn().mockResolvedValue(undefined),
  })

  it('渡すと「プロジェクト」の節を出し、編集できる人には結ぶ・外すを出す。渡さなければ節ごと出さない', () => {
    const section = projectsSection()
    const { unmount } = setup({ projectsSection: section })
    expect(screen.getByRole('region', { name: 'プロジェクト' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '開発 A' })).toHaveAttribute('href', '/o1/project/p1')
    fireEvent.click(screen.getByRole('button', { name: '開発 Aを外す' }))
    expect(section.onUnlink).toHaveBeenCalledWith('l1')
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを結ぶ' }))
    fireEvent.change(screen.getByRole('combobox', { name: '結ぶプロジェクト' }), { target: { value: 'p2' } })
    expect(section.onLink).toHaveBeenCalledWith('p2')
    unmount()
    setup()
    expect(screen.queryByRole('region', { name: 'プロジェクト' })).toBeNull()
  })

  it('見るだけの人には一覧だけで、結ぶ・外すを出さない', () => {
    setup({ projectsSection: projectsSection(), canEdit: false })
    expect(screen.getByRole('link', { name: '開発 A' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'プロジェクトを結ぶ' })).toBeNull()
    expect(screen.queryByRole('button', { name: '開発 Aを外す' })).toBeNull()
  })
})
