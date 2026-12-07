import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { OpportunityInspector } from '@/components/crm/OpportunityInspector'
import { todo } from './activityFixtures'
import type { CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import type { CrmOpportunity, CrmOpportunityStage } from '@/types/database'

/**
 * 商談の Inspector。上にフェーズの帯（有効なフェーズを並び順で・折り返さず横スクロール・今のフェーズを見える位置へ）。
 * 項目はその場で直す（保存ボタンは無い・外れたら保存）。見るだけの人には入力欄を出さない。
 */

function stage(api: string, sort: number, over: Partial<CrmOpportunityStage> = {}): CrmOpportunityStage {
  return {
    id: `st-${api}`,
    space_id: 's1',
    org_id: 'o1',
    created_by: null,
    updated_by: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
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

const stages = [
  stage('受注', 100, { is_closed: true, is_won: true }),
  stage('見積提出', 40, { is_default: true }),
  stage('対応待ち', 10),
  stage('旧フェーズ', 5, { is_active: false }),
  stage('失注', 90, { is_closed: true }),
]

const opportunity: CrmOpportunity = {
  id: 'p1',
  space_id: 's1',
  org_id: 'o1',
  sf_id: null,
  custom_fields: {},
  created_by: 'u1',
  updated_by: 'u1',
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  account_id: 'a1',
  name: '基幹刷新',
  stage_name: '見積提出',
  amount: 3000000,
  close_date: '2026-12-20',
  probability: 50,
  forecast_category: 'Pipeline',
  is_closed: false,
  is_won: false,
  type: '新規',
  lead_source: null,
  next_step: '見積を送る',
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

function setup(over: Partial<React.ComponentProps<typeof OpportunityInspector>> = {}) {
  return render(<OpportunityInspector opportunity={opportunity} stages={stages} accounts={accounts} owners={owners} canEdit canDelete {...handlers} {...over} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  handlers.onUpdate.mockResolvedValue(undefined)
  handlers.onDelete.mockResolvedValue(undefined)
})

describe('OpportunityInspector — フェーズの帯', () => {
  it('有効なフェーズだけを並び順（sort_order）で出す。今のフェーズが押された状態', () => {
    setup()
    const band = screen.getByRole('group', { name: 'フェーズ' })
    const labels = within(band).getAllByRole('button').map((b) => b.textContent)
    expect(labels).toEqual(['対応待ち', '見積提出', '失注', '受注'])
    expect(within(band).getByRole('button', { name: '見積提出' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(band).getByRole('button', { name: '対応待ち' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('折り返さず、横にスクロールする', () => {
    setup()
    const band = screen.getByRole('group', { name: 'フェーズ' })
    expect(band.className).toContain('overflow-x-auto')
    expect(band.className).toContain('flex-nowrap')
    for (const b of within(band).getAllByRole('button')) expect(b.className).toContain('whitespace-nowrap')
  })

  it('別のフェーズを押すと、stage_name だけを保存する。今のフェーズを押しても何もしない', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '受注' }))
    expect(handlers.onUpdate).toHaveBeenCalledWith({ stage_name: '受注' })
    handlers.onUpdate.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '見積提出' }))
    expect(handlers.onUpdate).not.toHaveBeenCalled()
  })

  it('無効になったフェーズにいる商談は、そのフェーズも帯に出す（今どこかが分かるように）', () => {
    setup({ opportunity: { ...opportunity, stage_name: '旧フェーズ' } })
    const band = screen.getByRole('group', { name: 'フェーズ' })
    expect(within(band).getAllByRole('button').map((b) => b.textContent)).toEqual(['旧フェーズ', '対応待ち', '見積提出', '失注', '受注'])
    expect(within(band).getByRole('button', { name: '旧フェーズ' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('今のフェーズが帯の真ん中に来る位置へスクロールする', () => {
    const offsetLeft = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetLeft')
    const offsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    Object.defineProperty(HTMLElement.prototype, 'offsetLeft', { configurable: true, get: () => 500 })
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 100 })
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 300 })
    try {
      setup()
      // 500 - (300 - 100) / 2
      expect(screen.getByRole('group', { name: 'フェーズ' }).scrollLeft).toBe(400)
    } finally {
      for (const [key, d] of [['offsetLeft', offsetLeft], ['offsetWidth', offsetWidth], ['clientWidth', clientWidth]] as const) {
        if (d) Object.defineProperty(HTMLElement.prototype, key, d)
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key]
      }
    }
  })

  it('見るだけの人は押せない', () => {
    setup({ canEdit: false })
    for (const b of within(screen.getByRole('group', { name: 'フェーズ' })).getAllByRole('button')) expect(b).toBeDisabled()
  })
})

describe('OpportunityInspector — 編集できる人', () => {
  it('項目を入力欄で出す。見出しは商談名', () => {
    setup()
    expect(screen.getByRole('heading', { name: '基幹刷新' })).toBeInTheDocument()
    expect(screen.getByLabelText('商談名')).toHaveValue('基幹刷新')
    expect(screen.getByLabelText('金額')).toHaveValue('3000000')
    expect(screen.getByLabelText('完了予定日')).toHaveValue('2026-12-20')
    expect(screen.getByLabelText('確度（%）')).toHaveValue('50')
    expect(screen.getByLabelText('種別')).toHaveValue('新規')
    expect(screen.getByLabelText('次のステップ')).toHaveValue('見積を送る')
    expect(screen.getByLabelText('担当')).toHaveValue('u-yamada')
  })

  it('外れたら保存する（変えた項目だけ。保存ボタンは無い）', () => {
    setup()
    const next = screen.getByLabelText('次のステップ')
    fireEvent.change(next, { target: { value: '契約書を送る' } })
    fireEvent.blur(next)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ next_step: '契約書を送る' })
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull()
  })

  it('空にした任意の項目は null で保存する', () => {
    setup()
    const type = screen.getByLabelText('種別')
    fireEvent.change(type, { target: { value: '' } })
    fireEvent.blur(type)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ type: null })
  })

  it('商談名は空にできない（元に戻して保存しない）', () => {
    setup()
    const name = screen.getByLabelText('商談名')
    fireEvent.change(name, { target: { value: '' } })
    fireEvent.blur(name)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    expect(name).toHaveValue('基幹刷新')
  })

  it('金額: カンマ・全角を読んで数にして保存。空は null。読めない値はその場で知らせて保存しない', () => {
    setup()
    const amount = screen.getByLabelText('金額')
    fireEvent.change(amount, { target: { value: '１,２００,０００' } })
    fireEvent.blur(amount)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ amount: 1200000 })
    handlers.onUpdate.mockClear()

    fireEvent.change(amount, { target: { value: '' } })
    fireEvent.blur(amount)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ amount: null })
    handlers.onUpdate.mockClear()

    fireEvent.change(amount, { target: { value: 'たくさん' } })
    fireEvent.blur(amount)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    expect(screen.getByText('金額は 0 以上の数字で入力してください（小数は 2 桁まで）')).toBeInTheDocument()
  })

  it('確度: 0〜100 の整数だけ。空は null', () => {
    setup()
    const p = screen.getByLabelText('確度（%）')
    fireEvent.change(p, { target: { value: '70' } })
    fireEvent.blur(p)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ probability: 70 })
    handlers.onUpdate.mockClear()

    fireEvent.change(p, { target: { value: '120' } })
    fireEvent.blur(p)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    expect(screen.getByText('確度は 0 から 100 までの整数で入力してください')).toBeInTheDocument()

    fireEvent.change(p, { target: { value: '' } })
    fireEvent.blur(p)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ probability: null })
  })

  it('完了予定日を変えると close_date を保存する。空にはできない', () => {
    setup()
    const date = screen.getByLabelText('完了予定日')
    fireEvent.change(date, { target: { value: '2027-01-15' } })
    expect(handlers.onUpdate).toHaveBeenCalledWith({ close_date: '2027-01-15' })
    handlers.onUpdate.mockClear()
    fireEvent.change(date, { target: { value: '' } })
    expect(handlers.onUpdate).not.toHaveBeenCalled()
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

describe('OpportunityInspector — 取引先・戻り先', () => {
  it('取引先の名前を押すと、取引先の Inspector へ移る', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '株式会社アルファ' }))
    expect(handlers.onOpenAccount).toHaveBeenCalledWith('a1')
  })

  it('取引先が無い商談は「取引先なし」と出す', () => {
    setup({ opportunity: { ...opportunity, account_id: null } })
    expect(screen.getByText('取引先なし')).toBeInTheDocument()
  })

  it('戻り先があれば先頭に「← 株式会社A」を出し、押すと戻る。無ければ出さない', () => {
    const onBack = vi.fn()
    const { unmount } = setup({ back: { label: '株式会社A', onBack } })
    fireEvent.click(screen.getByRole('button', { name: '← 株式会社A' }))
    expect(onBack).toHaveBeenCalled()
    unmount()
    setup()
    expect(screen.queryByRole('button', { name: /^←/ })).toBeNull()
  })
})

describe('OpportunityInspector — 見るだけの人', () => {
  it('入力欄を出さず、文字で見せる。削除も出ない', () => {
    setup({ canEdit: false })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByLabelText('完了予定日')).toBeNull()
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
    expect(screen.getByText('¥3,000,000')).toBeInTheDocument()
    expect(screen.getByText('2026-12-20')).toBeInTheDocument()
    expect(screen.getByText('山田')).toBeInTheDocument()
  })

  it('取引先の名前は押せる', () => {
    setup({ canEdit: false })
    fireEvent.click(screen.getByRole('button', { name: '株式会社アルファ' }))
    expect(handlers.onOpenAccount).toHaveBeenCalledWith('a1')
  })
})

describe('OpportunityInspector — 削除', () => {
  it('編集できても、付けられる人でなければ削除は出ない（取引先と同じ決まり）', () => {
    setup({ canDelete: false })
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
  })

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
    fireEvent.click(within(screen.getByTestId('crm-opportunity-inspector')).getByRole('button', { name: '閉じる' }))
    expect(handlers.onClose).toHaveBeenCalled()
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('OpportunityInspector — 活動の節', () => {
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

describe('OpportunityInspector — 責任者の節', () => {
  const contactRolesSection = () => ({
    roles: [
      {
        id: 'r1', space_id: 's1', org_id: 'o1', sf_id: null, custom_fields: {}, created_by: 'u1', updated_by: null,
        created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
        opportunity_id: 'p1', contact_id: 'c1', role: 'Decision Maker', is_primary: true,
      },
    ],
    contacts: [
      { id: 'c1', name: '田中 太郎', account_id: 'a1' },
      { id: 'c2', name: '鈴木 花子', account_id: 'a1' },
      { id: 'c3', name: '別会社 一郎', account_id: 'a2' },
    ],
    onAdd: vi.fn(),
    onSetRole: vi.fn(),
    onSetPrimary: vi.fn(),
    onRemove: vi.fn(),
    onOpenContact: vi.fn(),
  })

  it('contactRolesSection を渡すと「責任者」の節を出し、商談の取引先の責任者から追加できる', () => {
    const section = contactRolesSection()
    setup({ contactRolesSection: section })
    const region = screen.getByRole('region', { name: '責任者' })
    expect(within(region).getByRole('heading', { name: '責任者 (1)' })).toBeInTheDocument()
    fireEvent.click(within(region).getByRole('button', { name: '田中 太郎' }))
    expect(section.onOpenContact).toHaveBeenCalledWith('c1')
    fireEvent.click(within(region).getByRole('button', { name: '責任者を追加' }))
    const picker = within(region).getByLabelText('追加する責任者')
    // 商談の取引先は a1。別の取引先（a2）の人は出ない
    expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual(['選んでください', '鈴木 花子'])
    fireEvent.change(picker, { target: { value: 'c2' } })
    expect(section.onAdd).toHaveBeenCalledWith('c2')
  })

  it('渡さなければ節を出さない', () => {
    setup()
    expect(screen.queryByRole('region', { name: '責任者' })).toBeNull()
  })

  it('見るだけの人には、追加・役割の選択・外すを出さない', () => {
    setup({ contactRolesSection: contactRolesSection(), canEdit: false })
    const region = screen.getByRole('region', { name: '責任者' })
    expect(within(region).getByText('決裁者')).toBeInTheDocument()
    expect(within(region).queryByRole('button', { name: '責任者を追加' })).toBeNull()
    expect(within(region).queryByRole('combobox')).toBeNull()
    expect(within(region).queryByRole('button', { name: '田中 太郎を外す' })).toBeNull()
  })
})

const customFieldsSection = (): CustomFieldsSectionData => ({
  defs: [{ id: 'd1', api_name: 'Rank__c', label: 'ランク', data_type: 'text', picklist_values: [], sort_order: 1 }],
  values: { Rank__c: 'A' },
  canManage: false,
  settingsHref: '/o1/project/s1/settings',
  onSave: vi.fn().mockResolvedValue(null),
})

describe('OpportunityInspector — その他の項目', () => {
  it('渡すと、カスタム項目を入力欄で出す。渡さなければ出さない', () => {
    const { unmount } = setup({ customFieldsSection: customFieldsSection() })
    expect(screen.getByLabelText('ランク')).toHaveValue('A')
    unmount()
    setup()
    expect(screen.queryByRole('region', { name: 'その他の項目' })).toBeNull()
  })
})

describe('OpportunityInspector — プロジェクト', () => {
  const projectsSection = (disabledReason: string | null = null) => ({
    items: [{ id: 'l1', name: '開発 A', href: '/o1/project/p1' }],
    create: { accountId: 'a1', initialName: '基幹刷新', disabledReason, onCreate: vi.fn().mockResolvedValue(null) },
  })

  it('取引先に結んだプロジェクトの一覧と「プロジェクトを作る」を出す（商談の名前が初期値）。結ぶ・外すは出さない', () => {
    const section = projectsSection()
    setup({ projectsSection: section })
    expect(screen.getByRole('region', { name: 'プロジェクト' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '開発 A' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'プロジェクトを結ぶ' })).toBeNull()
    expect(screen.queryByRole('button', { name: '開発 Aを外す' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    expect(screen.getByRole('textbox', { name: 'プロジェクト名' })).toHaveValue('基幹刷新')
  })

  it('取引先が空のときは作れず、理由を出す', () => {
    setup({ projectsSection: projectsSection('取引先を決めると、プロジェクトを作れます') })
    expect(screen.getByRole('button', { name: 'プロジェクトを作る' })).toBeDisabled()
    expect(screen.getByText('取引先を決めると、プロジェクトを作れます')).toBeInTheDocument()
  })

  it('取引先 A で作れたが結べなかったあと、商談の取引先を B に変えたら、「結び直す」は消える（A 向けのプロジェクトを B に結ばない）', async () => {
    const created = { id: 'p9', name: '導入 A' }
    const onCreate = vi.fn().mockResolvedValue({ message: '結べませんでした', created })
    const section = (accountId: string | null) => ({
      items: [],
      create: { accountId, initialName: '基幹刷新', disabledReason: accountId ? null : '取引先を決めると、プロジェクトを作れます', onCreate },
    })
    const view = setup({ projectsSection: section('a1') })
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    fireEvent.click(screen.getByRole('button', { name: '作る' }))
    expect(await screen.findByRole('button', { name: '結び直す' })).toBeInTheDocument()
    onCreate.mockClear()

    view.rerender(
      <OpportunityInspector
        opportunity={{ ...opportunity, account_id: 'a2' }}
        stages={stages}
        accounts={accounts}
        owners={owners}
        canEdit
        canDelete
        {...handlers}
        projectsSection={section('a2')}
      />
    )
    expect(screen.queryByRole('button', { name: '結び直す' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull()
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('見るだけの人には作るを出さない。渡さなければ節ごと出さない', () => {
    const { unmount } = setup({ projectsSection: projectsSection(), canEdit: false, canDelete: false })
    expect(screen.queryByRole('button', { name: 'プロジェクトを作る' })).toBeNull()
    unmount()
    setup()
    expect(screen.queryByRole('region', { name: 'プロジェクト' })).toBeNull()
  })
})
