import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { LeadInspector } from '@/components/crm/LeadInspector'
import type { CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import type { CrmLead, CrmLeadStatus } from '@/types/database'

/**
 * リードの Inspector。編集できる人は項目をその場で直す（保存ボタンは無い）。
 * 「取引を開始」でパネルを開く。取引開始済みのリードは読むだけで、作られた取引先・商談へ移れる。
 */

const lead: CrmLead = {
  id: 'l1',
  space_id: 's1',
  org_id: 'o1',
  sf_id: null,
  custom_fields: {},
  created_by: 'u1',
  updated_by: null,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  last_name: '鈴木',
  first_name: '一郎',
  name: '鈴木 一郎',
  last_name_kana: null,
  first_name_kana: null,
  company: '株式会社C',
  company_kana: null,
  title: '課長',
  email: 'suzuki@example.com',
  phone: '03-1234-5678',
  mobile_phone: null,
  phone_digits: '0312345678 ',
  website: null,
  status: '未対応',
  lead_source: null,
  industry: null,
  rating: null,
  annual_revenue: null,
  number_of_employees: null,
  postal_code: null,
  state: null,
  city: null,
  street: null,
  country: null,
  description: '',
  owner_id: 'u-yamada',
  is_converted: false,
  converted_date: null,
  converted_account_id: null,
  converted_contact_id: null,
  converted_opportunity_id: null,
}

function status(api: string, sort: number, over: Partial<CrmLeadStatus> = {}): CrmLeadStatus {
  return {
    id: `ls-${api}`,
    space_id: 's1',
    org_id: 'o1',
    created_by: null,
    updated_by: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    api_name: api,
    label: api,
    sort_order: sort,
    is_default: false,
    is_converted: false,
    ...over,
  }
}

const statuses = [status('未対応', 1, { is_default: true }), status('対応中', 2), status('取引開始済み', 3, { is_converted: true })]
const accounts = [
  { id: 'a1', name: '株式会社アルファ', name_kana: null, account_number: null, phone: null, phone_digits: null, owner_id: null, archived_at: null },
]
const owners = [
  { id: 'u-me', name: '田中' },
  { id: 'u-yamada', name: '山田' },
]
const handlers = {
  onUpdate: vi.fn(),
  onConvert: vi.fn(),
  onDelete: vi.fn(),
  onClose: vi.fn(),
  onOpenAccount: vi.fn(),
  onOpenContact: vi.fn(),
  onOpenOpportunity: vi.fn(),
}

function setup(over: Partial<React.ComponentProps<typeof LeadInspector>> = {}) {
  return render(
    <LeadInspector
      lead={lead}
      statuses={statuses}
      accounts={accounts}
      owners={owners}
      meId="u-me"
      canEdit
      canDelete
      {...handlers}
      {...over}
    />
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  handlers.onUpdate.mockResolvedValue(undefined)
  handlers.onConvert.mockResolvedValue(true)
  handlers.onDelete.mockResolvedValue(undefined)
})

describe('LeadInspector — 編集できる人', () => {
  it('項目を入力欄で出す。見出しは姓名をつないだ名前', () => {
    setup()
    expect(screen.getByRole('heading', { name: '鈴木 一郎' })).toBeInTheDocument()
    expect(screen.getByLabelText('姓')).toHaveValue('鈴木')
    expect(screen.getByLabelText('名')).toHaveValue('一郎')
    expect(screen.getByLabelText('会社名')).toHaveValue('株式会社C')
    expect(screen.getByLabelText('役職')).toHaveValue('課長')
    expect(screen.getByLabelText('メール')).toHaveValue('suzuki@example.com')
    expect(screen.getByLabelText('電話')).toHaveValue('03-1234-5678')
    expect(screen.getByLabelText('状況')).toHaveValue('未対応')
    expect(screen.getByLabelText('担当')).toHaveValue('u-yamada')
  })

  it('外れたら保存する（変えた項目だけ。保存ボタンは無い）。空は null', () => {
    setup()
    const title = screen.getByLabelText('役職')
    fireEvent.change(title, { target: { value: '部長' } })
    fireEvent.blur(title)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ title: '部長' })
    const email = screen.getByLabelText('メール')
    fireEvent.change(email, { target: { value: '' } })
    fireEvent.blur(email)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ email: null })
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull()
  })

  it('姓・会社名は空にできない（元に戻して保存しない）', () => {
    setup()
    for (const label of ['姓', '会社名']) {
      const input = screen.getByLabelText(label)
      fireEvent.change(input, { target: { value: '' } })
      fireEvent.blur(input)
    }
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    expect(screen.getByLabelText('姓')).toHaveValue('鈴木')
    expect(screen.getByLabelText('会社名')).toHaveValue('株式会社C')
  })

  it('メールの形が明らかに違えば知らせて保存しない', () => {
    setup()
    const email = screen.getByLabelText('メール')
    fireEvent.change(email, { target: { value: 'ここはメールではない' } })
    fireEvent.blur(email)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    expect(screen.getByText('メールアドレスの形で入力してください')).toBeInTheDocument()
  })

  it('状況の選択肢に「取引開始済み」は出さない。選ぶと保存する', () => {
    setup()
    const select = screen.getByLabelText('状況')
    expect(Array.from(select.querySelectorAll('option')).map((o) => o.textContent)).toEqual(['未対応', '対応中'])
    fireEvent.change(select, { target: { value: '対応中' } })
    expect(handlers.onUpdate).toHaveBeenCalledWith({ status: '対応中' })
  })

  it('担当を変えると保存する', () => {
    setup()
    fireEvent.change(screen.getByLabelText('担当'), { target: { value: 'u-me' } })
    expect(handlers.onUpdate).toHaveBeenCalledWith({ owner_id: 'u-me' })
  })
})

describe('LeadInspector — 取引の開始', () => {
  it('「取引を開始」を押すとパネルが開き、開始すると渡す。成功したらパネルを閉じる', async () => {
    setup()
    expect(screen.queryByRole('region', { name: '取引の開始' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取引を開始' }))
    const panel = screen.getByRole('region', { name: '取引の開始' })
    // 担当の既定はリードの担当
    expect(panel.querySelector('select')).toHaveValue('u-yamada')
    fireEvent.click(within(panel).getByRole('button', { name: '取引を開始' }))
    await waitFor(() => expect(handlers.onConvert).toHaveBeenCalledTimes(1))
    expect(handlers.onConvert).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: null, accountName: '株式会社C', createOpportunity: true, ownerId: 'u-yamada' })
    )
    await waitFor(() => expect(screen.queryByRole('region', { name: '取引の開始' })).not.toBeInTheDocument())
  })

  it('パネルの「やめる」で閉じる。入口のボタンが戻る', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '取引を開始' }))
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
    expect(screen.queryByRole('region', { name: '取引の開始' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取引を開始' })).toBeInTheDocument()
  })

  it('担当が選べる人にいないリードは、自分を既定にする', () => {
    setup({ lead: { ...lead, owner_id: null } })
    fireEvent.click(screen.getByRole('button', { name: '取引を開始' }))
    const panel = screen.getByRole('region', { name: '取引の開始' })
    expect(panel.querySelector('select')).toHaveValue('u-me')
  })

  it('見るだけの人には「取引を開始」を出さない', () => {
    setup({ canEdit: false })
    expect(screen.queryByRole('button', { name: '取引を開始' })).not.toBeInTheDocument()
  })
})

describe('LeadInspector — 取引開始済み', () => {
  const converted: CrmLead = {
    ...lead,
    is_converted: true,
    status: '取引開始済み',
    converted_date: '2026-12-05',
    converted_account_id: 'a1',
    converted_contact_id: 'c9',
    converted_opportunity_id: 'o9',
  }

  it('項目は入力欄でなく文字。「取引を開始」は出さず、作られた取引先・商談へ移れる', () => {
    setup({ lead: converted })
    expect(screen.queryByLabelText('役職')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '取引を開始' })).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: '取引開始済み' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取引先を開く' }))
    expect(handlers.onOpenAccount).toHaveBeenCalledWith('a1')
    fireEvent.click(screen.getByRole('button', { name: '商談を開く' }))
    expect(handlers.onOpenOpportunity).toHaveBeenCalledWith('o9')
  })

  it('活動は付けられない。「活動を追加」は出さず、変換先の責任者・取引先へ移って付けるよう案内する', () => {
    setup({ lead: converted })
    expect(screen.queryByRole('button', { name: /活動を追加/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '活動' })).not.toBeInTheDocument()
    expect(screen.getByText(/活動は.*責任者.*取引先/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '責任者を開く' }))
    expect(handlers.onOpenContact).toHaveBeenCalledWith('c9')
  })

  it('取引開始前のリードには、取引開始済みの案内を出さない', () => {
    setup()
    expect(screen.queryByRole('button', { name: '責任者を開く' })).not.toBeInTheDocument()
  })

  it('商談を作らなかったときは「商談を開く」を出さない', () => {
    setup({ lead: { ...converted, converted_opportunity_id: null } })
    expect(screen.queryByRole('button', { name: '商談を開く' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取引先を開く' })).toBeInTheDocument()
  })
})

describe('LeadInspector — 削除・閉じる', () => {
  it('削除は管理者（canDelete）だけ。確認してから消す', () => {
    const first = setup({ canDelete: false })
    expect(screen.queryByRole('button', { name: '削除' })).not.toBeInTheDocument()
    first.unmount()
    setup()
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    expect(handlers.onDelete).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '削除する' }))
    expect(handlers.onDelete).toHaveBeenCalledTimes(1)
  })

  it('閉じるボタンと戻り先', () => {
    const onBack = vi.fn()
    setup({ back: { label: '株式会社アルファ', onBack } })
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }))
    expect(handlers.onClose).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '← 株式会社アルファ' }))
    expect(onBack).toHaveBeenCalled()
  })
})

const customFieldsSection = (): CustomFieldsSectionData => ({
  defs: [{ id: 'd1', api_name: 'Rank__c', label: 'ランク', data_type: 'text', picklist_values: [], sort_order: 1 }],
  values: { Rank__c: 'A' },
  canManage: false,
  settingsHref: '/o1/project/s1/settings',
  onSave: vi.fn().mockResolvedValue(null),
})

describe('LeadInspector — その他の項目', () => {
  it('渡すと、カスタム項目を入力欄で出す', () => {
    setup({ customFieldsSection: customFieldsSection() })
    expect(screen.getByLabelText('ランク')).toHaveValue('A')
  })
  it('取引開始済みのリードは、編集できる人でも読むだけ（DB も断る）', () => {
    setup({ customFieldsSection: customFieldsSection(), lead: { ...lead, is_converted: true } })
    expect(screen.queryByLabelText('ランク')).toBeNull()
    expect(screen.getByRole('region', { name: 'その他の項目' })).toHaveTextContent('A')
  })
})
