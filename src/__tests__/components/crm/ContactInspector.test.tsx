import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { ContactInspector } from '@/components/crm/ContactInspector'
import { todo } from './activityFixtures'
import type { CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import type { CrmContact } from '@/types/database'

/**
 * 責任者の Inspector。編集できる人は項目をその場で直す（保存ボタンは無い・外れたら保存）。
 * 見るだけの人には入力欄を出さない。取引先の名前を押すと取引先の Inspector へ移る。
 */

const contact: CrmContact = {
  id: 'c1',
  space_id: 's1',
  org_id: 'o1',
  sf_id: null,
  custom_fields: {},
  created_by: 'u1',
  updated_by: 'u1',
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  account_id: 'a1',
  last_name: '田中',
  first_name: '太郎',
  name: '田中 太郎',
  last_name_kana: 'タナカ',
  first_name_kana: 'タロウ',
  title: '部長',
  department: '営業部',
  email: 'taro@example.com',
  phone: '03-1234-5678',
  mobile_phone: '090-1111-2222',
  phone_digits: '0312345678 09011112222',
  lead_source: null,
  description: '',
  owner_id: 'u-yamada',
}

const accounts = [
  { id: 'a1', name: '株式会社アルファ', name_kana: null, account_number: null, phone: null, phone_digits: null, owner_id: null, archived_at: null },
  { id: 'a2', name: 'ベータ商事', name_kana: null, account_number: null, phone: null, phone_digits: null, owner_id: null, archived_at: null },
]
const owners = [
  { id: 'u-me', name: '田中' },
  { id: 'u-yamada', name: '山田' },
]
const handlers = { onUpdate: vi.fn(), onDelete: vi.fn(), onClose: vi.fn(), onOpenAccount: vi.fn() }

function setup(over: Partial<React.ComponentProps<typeof ContactInspector>> = {}) {
  return render(<ContactInspector contact={contact} accounts={accounts} owners={owners} canEdit {...handlers} {...over} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  handlers.onUpdate.mockResolvedValue(undefined)
  handlers.onDelete.mockResolvedValue(undefined)
})

describe('ContactInspector — 編集できる人', () => {
  it('項目を入力欄で出す。見出しは姓名をつないだ名前', () => {
    setup()
    expect(screen.getByRole('heading', { name: '田中 太郎' })).toBeInTheDocument()
    expect(screen.getByLabelText('姓')).toHaveValue('田中')
    expect(screen.getByLabelText('名')).toHaveValue('太郎')
    expect(screen.getByLabelText('姓（フリガナ）')).toHaveValue('タナカ')
    expect(screen.getByLabelText('名（フリガナ）')).toHaveValue('タロウ')
    expect(screen.getByLabelText('役職')).toHaveValue('部長')
    expect(screen.getByLabelText('部署')).toHaveValue('営業部')
    expect(screen.getByLabelText('メール')).toHaveValue('taro@example.com')
    expect(screen.getByLabelText('電話')).toHaveValue('03-1234-5678')
    expect(screen.getByLabelText('携帯')).toHaveValue('090-1111-2222')
    expect(screen.getByLabelText('担当')).toHaveValue('u-yamada')
  })

  it('外れたら保存する（変えた項目だけ。保存ボタンは無い）', () => {
    setup()
    const title = screen.getByLabelText('役職')
    fireEvent.change(title, { target: { value: '取締役' } })
    fireEvent.blur(title)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ title: '取締役' })
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull()
  })

  it('空にした任意の項目は null で保存する', () => {
    setup()
    const dept = screen.getByLabelText('部署')
    fireEvent.change(dept, { target: { value: '' } })
    fireEvent.blur(dept)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ department: null })
  })

  it('姓は空にできない（元に戻して保存しない）', () => {
    setup()
    const last = screen.getByLabelText('姓')
    fireEvent.change(last, { target: { value: '' } })
    fireEvent.blur(last)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    expect(last).toHaveValue('田中')
  })

  it('メールの形が明らかに違えば、その場で知らせて保存しない', () => {
    setup()
    const email = screen.getByLabelText('メール')
    fireEvent.change(email, { target: { value: 'ここはメールではない' } })
    fireEvent.blur(email)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    expect(screen.getByText('メールアドレスの形で入力してください')).toBeInTheDocument()
  })

  it('担当を変えると保存する', () => {
    setup()
    fireEvent.change(screen.getByLabelText('担当'), { target: { value: 'u-me' } })
    expect(handlers.onUpdate).toHaveBeenCalledWith({ owner_id: 'u-me' })
  })

  it('取引先を選び直すと、account_id を保存する', () => {
    setup()
    const box = screen.getByRole('combobox', { name: '取引先を変える' })
    fireEvent.focus(box)
    fireEvent.change(box, { target: { value: 'ベータ' } })
    fireEvent.mouseDown(screen.getByRole('option', { name: 'ベータ商事' }))
    expect(handlers.onUpdate).toHaveBeenCalledWith({ account_id: 'a2' })
  })
})

describe('ContactInspector — 取引先', () => {
  it('取引先の名前を押すと、取引先の Inspector へ移る', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '株式会社アルファ' }))
    expect(handlers.onOpenAccount).toHaveBeenCalledWith('a1')
  })

  it('取引先が無い責任者は「取引先なし」と出す', () => {
    setup({ contact: { ...contact, account_id: null } })
    expect(screen.getByText('取引先なし')).toBeInTheDocument()
  })
})

describe('ContactInspector — 戻り先', () => {
  it('戻り先があれば、先頭に「← 株式会社A」を出し、押すと戻る', () => {
    const onBack = vi.fn()
    setup({ back: { label: '株式会社A', onBack } })
    fireEvent.click(screen.getByRole('button', { name: '← 株式会社A' }))
    expect(onBack).toHaveBeenCalled()
  })

  it('戻り先が無ければ出さない', () => {
    setup()
    expect(screen.queryByRole('button', { name: /^←/ })).toBeNull()
  })
})

describe('ContactInspector — 見るだけの人', () => {
  it('入力欄を出さず、文字で見せる。削除も出ない', () => {
    setup({ canEdit: false })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
    expect(screen.getByText('部長')).toBeInTheDocument()
    expect(screen.getByText('山田')).toBeInTheDocument()
  })

  it('取引先の名前は押せる（見るだけでも移れる）', () => {
    setup({ canEdit: false })
    fireEvent.click(screen.getByRole('button', { name: '株式会社アルファ' }))
    expect(handlers.onOpenAccount).toHaveBeenCalledWith('a1')
  })
})

describe('ContactInspector — 削除', () => {
  it('編集できる人は消せる。確認はその場で出し、モーダルにしない', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '削除する' }))
    expect(handlers.onDelete).toHaveBeenCalled()
  })

  it('やめるで確認を閉じる', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
    expect(screen.queryByRole('button', { name: '削除する' })).toBeNull()
  })

  it('閉じるを押すと onClose', () => {
    setup()
    fireEvent.click(within(screen.getByTestId('crm-contact-inspector')).getByRole('button', { name: '閉じる' }))
    expect(handlers.onClose).toHaveBeenCalled()
  })
})

describe('ContactInspector — 活動の節', () => {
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

describe('ContactInspector — その他の項目', () => {
  it('渡すと、カスタム項目を入力欄で出す', () => {
    setup({ customFieldsSection: customFieldsSection() })
    expect(screen.getByRole('region', { name: 'その他の項目' })).toBeInTheDocument()
    expect(screen.getByLabelText('ランク')).toHaveValue('A')
  })
  it('渡さなければ節を出さない', () => {
    setup()
    expect(screen.queryByRole('region', { name: 'その他の項目' })).toBeNull()
  })
  it('見るだけの人には入力欄を出さない', () => {
    setup({ customFieldsSection: customFieldsSection(), canEdit: false })
    expect(screen.queryByLabelText('ランク')).toBeNull()
    expect(screen.getByRole('region', { name: 'その他の項目' })).toHaveTextContent('A')
  })
})
