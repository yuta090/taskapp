import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { ActivityInspector } from '@/components/crm/ActivityInspector'
import { resetReminderSaveLockForTests } from '@/components/crm/reminderSaveLock'
import { event, todo } from './activityFixtures'
import type { CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import type { CrmActivity, CrmTaskStatus } from '@/types/database'

/**
 * 活動（ToDo）の Inspector。編集できる人は項目をその場で直す（保存ボタンは無い・外れたら保存）。
 * 見るだけの人には入力欄を出さない。削除はモーダルにせず、中の確認ボックス。
 */

const statuses: CrmTaskStatus[] = [
  { id: 'st1', space_id: 's1', org_id: 'o1', api_name: 'not_started', label: '未着手', sort_order: 1, is_default: true, is_closed: false },
  { id: 'st2', space_id: 's1', org_id: 'o1', api_name: 'in_progress', label: '進行中', sort_order: 2, is_default: false, is_closed: false },
  { id: 'st3', space_id: 's1', org_id: 'o1', api_name: 'completed', label: '完了', sort_order: 3, is_default: false, is_closed: true },
] as unknown as CrmTaskStatus[]

const owners = [
  { id: 'u1', name: '田中' },
  { id: 'u2', name: '山田' },
]

const handlers = { onUpdate: vi.fn(), onDelete: vi.fn(), onClose: vi.fn(), onOpenRelated: vi.fn() }
const related = [
  { kind: 'opportunity' as const, id: 'o-1', name: '基幹刷新' },
  { kind: 'account' as const, id: 'a1', name: '株式会社A' },
]

function setup(over: Partial<React.ComponentProps<typeof ActivityInspector>> = {}, activity: CrmActivity = todo({ id: 't1' })) {
  return render(
    <ActivityInspector activity={activity} statuses={statuses} owners={owners} related={related} canEdit canDelete {...handlers} {...over} />
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  resetReminderSaveLockForTests()
})

describe('ActivityInspector', () => {
  it('件名・期日・状況・優先度・担当・説明を出し、関連先（商談・取引先）が押せる', () => {
    setup()
    expect(screen.getByLabelText('件名')).toHaveValue('見積もりを送る')
    expect(screen.getByLabelText('期日')).toHaveValue('2026-12-10')
    expect(screen.getByLabelText('状況')).toHaveValue('not_started')
    expect(screen.getByLabelText('担当')).toHaveValue('u1')
    fireEvent.click(screen.getByRole('button', { name: /基幹刷新/ }))
    expect(handlers.onOpenRelated).toHaveBeenCalledWith({ kind: 'opportunity', id: 'o-1' })
  })

  it('状況の選択肢は並び順（sort_order）どおり', () => {
    setup()
    const options = Array.from((screen.getByLabelText('状況') as HTMLSelectElement).options).map((o) => o.textContent)
    expect(options).toEqual(['未着手', '進行中', '完了'])
  })

  it('件名を直して外れると保存する（保存ボタンは無い）', () => {
    setup()
    const input = screen.getByLabelText('件名')
    fireEvent.change(input, { target: { value: '見積もりを再送' } })
    fireEvent.blur(input)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ subject: '見積もりを再送' })
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull()
  })

  it('件名を空にしても保存しない（必須）', () => {
    setup()
    const input = screen.getByLabelText('件名')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
  })

  it('期日を変える・消すと、その場で保存（消すと null）', () => {
    setup()
    fireEvent.change(screen.getByLabelText('期日'), { target: { value: '2026-12-15' } })
    expect(handlers.onUpdate).toHaveBeenLastCalledWith({ activity_date: '2026-12-15' })
    fireEvent.change(screen.getByLabelText('期日'), { target: { value: '' } })
    expect(handlers.onUpdate).toHaveBeenLastCalledWith({ activity_date: null })
  })

  it('状況・優先度・担当を選ぶと保存（優先度の未設定は null）', () => {
    setup({}, todo({ id: 't1', priority: '高' }))
    fireEvent.change(screen.getByLabelText('状況'), { target: { value: 'completed' } })
    expect(handlers.onUpdate).toHaveBeenLastCalledWith({ status: 'completed' })
    fireEvent.change(screen.getByLabelText('優先度'), { target: { value: '' } })
    expect(handlers.onUpdate).toHaveBeenLastCalledWith({ priority: null })
    fireEvent.change(screen.getByLabelText('担当'), { target: { value: 'u2' } })
    expect(handlers.onUpdate).toHaveBeenLastCalledWith({ owner_id: 'u2' })
  })

  it('見るだけの人には入力欄を出さず、文字で見せる', () => {
    setup({ canEdit: false, canDelete: false })
    expect(screen.queryByLabelText('件名')).toBeNull()
    expect(screen.getByRole('heading', { name: '見積もりを送る' })).toBeInTheDocument()
    expect(screen.getByText('未着手')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '削除' })).toBeNull()
  })

  it('削除は確認ボックス（モーダルではない）を経て onDelete', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(handlers.onDelete).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '削除する' }))
    expect(handlers.onDelete).toHaveBeenCalledTimes(1)
  })

  it('「← 戻り先」と閉じるが使える', () => {
    const onBack = vi.fn()
    setup({ back: { label: '基幹刷新', onBack } })
    fireEvent.click(screen.getByRole('button', { name: '← 基幹刷新' }))
    expect(onBack).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }))
    expect(handlers.onClose).toHaveBeenCalled()
  })
})

describe('ActivityInspector（行動 Event）', () => {
  const ev = (over: Partial<CrmActivity> = {}) => event({ id: 'e1', location: '本社 3 階', description: '要件確認', ...over })

  it('見出しは「行動」。件名・開始・終了・終日・場所・説明・担当・関連先を出し、状況・優先度・期日は出さない', () => {
    setup({}, ev())
    expect(screen.getByText('行動', { selector: 'span' })).toBeInTheDocument()
    expect(screen.queryByText('ToDo', { selector: 'span' })).toBeNull()
    expect(screen.getByLabelText('件名')).toHaveValue('打ち合わせ')
    expect(screen.getByLabelText('開始')).toHaveValue('2026-12-08T14:00')
    expect(screen.getByLabelText('終了')).toHaveValue('2026-12-08T15:00')
    expect(screen.getByLabelText('終日')).not.toBeChecked()
    expect(screen.getByLabelText('場所')).toHaveValue('本社 3 階')
    expect(screen.getByLabelText('説明')).toHaveValue('要件確認')
    expect(screen.getByLabelText('担当')).toHaveValue('u1')
    expect(screen.getByRole('button', { name: /基幹刷新/ })).toBeInTheDocument()
    for (const name of ['状況', '優先度', '期日']) expect(screen.queryByLabelText(name)).toBeNull()
  })

  it('ToDo のときは開始・終了・終日・場所を出さない', () => {
    setup()
    for (const name of ['開始', '終了', '終日', '場所']) expect(screen.queryByLabelText(name)).toBeNull()
  })

  it('開始を動かして外れると、終了も同じ幅だけずらして保存する（保存ボタンは無い）', () => {
    setup({}, ev())
    const start = screen.getByLabelText('開始')
    fireEvent.change(start, { target: { value: '2026-12-08T15:30' } })
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    fireEvent.blur(start)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ start_at: '2026-12-08T15:30:00+09:00', end_at: '2026-12-08T16:30:00+09:00' })
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull()
  })

  it('開始を日をまたいで動かすと、終了も日をまたぐ', () => {
    setup({}, ev())
    const start = screen.getByLabelText('開始')
    fireEvent.change(start, { target: { value: '2026-12-10T14:00' } })
    fireEvent.blur(start)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ start_at: '2026-12-10T14:00:00+09:00', end_at: '2026-12-10T15:00:00+09:00' })
  })

  it('Enter でも保存する。値が変わらなければ保存しない', () => {
    setup({}, ev())
    const start = screen.getByLabelText('開始')
    fireEvent.blur(start)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    fireEvent.change(start, { target: { value: '2026-12-08T13:00' } })
    fireEvent.keyDown(start, { key: 'Enter' })
    expect(handlers.onUpdate).toHaveBeenCalledWith({ start_at: '2026-12-08T13:00:00+09:00', end_at: '2026-12-08T14:00:00+09:00' })
  })

  it('終了だけを直して保存する。開始より前の終了は保存せず、元に戻して知らせる', () => {
    setup({}, ev())
    const end = screen.getByLabelText('終了')
    fireEvent.change(end, { target: { value: '2026-12-08T17:00' } })
    fireEvent.blur(end)
    expect(handlers.onUpdate).toHaveBeenLastCalledWith({ end_at: '2026-12-08T17:00:00+09:00' })

    handlers.onUpdate.mockClear()
    fireEvent.change(end, { target: { value: '2026-12-08T13:00' } })
    fireEvent.blur(end)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('終了は開始より後にしてください')
    expect(end).toHaveValue('2026-12-08T15:00')
  })

  it('空にして外れても保存しない（開始・終了は必須）', () => {
    setup({}, ev())
    const start = screen.getByLabelText('開始')
    fireEvent.change(start, { target: { value: '' } })
    fireEvent.blur(start)
    expect(handlers.onUpdate).not.toHaveBeenCalled()
    expect(start).toHaveValue('2026-12-08T14:00')
  })

  it('終日にすると、開始・終了は日付だけ（0:00）で保存する', () => {
    setup({}, ev())
    fireEvent.click(screen.getByLabelText('終日'))
    expect(handlers.onUpdate).toHaveBeenCalledWith({ is_all_day: true, start_at: '2026-12-08T00:00:00+09:00', end_at: '2026-12-08T00:00:00+09:00' })
  })

  it('終日の行動は date の入力。終日を外すと、終了が開始以前なら 1 時間後にする', () => {
    setup({}, ev({ is_all_day: true, start_at: '2026-12-08T00:00:00+09:00', end_at: '2026-12-08T00:00:00+09:00' }))
    const start = screen.getByLabelText('開始') as HTMLInputElement
    expect(start.type).toBe('date')
    expect(start).toHaveValue('2026-12-08')
    fireEvent.click(screen.getByLabelText('終日'))
    expect(handlers.onUpdate).toHaveBeenCalledWith({ is_all_day: false, end_at: '2026-12-08T01:00:00+09:00' })
  })

  it('場所・担当をその場で保存', () => {
    setup({}, ev())
    const place = screen.getByLabelText('場所')
    fireEvent.change(place, { target: { value: 'オンライン' } })
    fireEvent.blur(place)
    expect(handlers.onUpdate).toHaveBeenLastCalledWith({ location: 'オンライン' })
    fireEvent.change(screen.getByLabelText('担当'), { target: { value: 'u2' } })
    expect(handlers.onUpdate).toHaveBeenLastCalledWith({ owner_id: 'u2' })
  })

  it('見るだけの人には入力欄を出さず、日時を文字で見せる', () => {
    setup({ canEdit: false, canDelete: false }, ev())
    expect(screen.queryByLabelText('開始')).toBeNull()
    expect(screen.queryByLabelText('終日')).toBeNull()
    expect(screen.getByText('2026/12/08 14:00')).toBeInTheDocument()
    expect(screen.getByText('2026/12/08 15:00')).toBeInTheDocument()
    expect(screen.getByText('本社 3 階')).toBeInTheDocument()
  })

  it('削除の確認は「この行動を削除します」', () => {
    setup({}, ev())
    fireEvent.click(screen.getByRole('button', { name: '削除' }))
    expect(screen.getByText('この行動を削除します。元に戻せません。')).toBeInTheDocument()
  })
})

const customFieldsSection = (): CustomFieldsSectionData => ({
  defs: [{ id: 'd1', api_name: 'Rank__c', label: 'ランク', data_type: 'text', picklist_values: [], sort_order: 1 }],
  values: { Rank__c: 'A' },
  canManage: false,
  settingsHref: '/o1/project/s1/settings',
  onSave: vi.fn().mockResolvedValue(null),
})

describe('ActivityInspector — その他の項目', () => {
  it('渡すと、カスタム項目を入力欄で出す。渡さなければ出さない', () => {
    const { unmount } = setup({ customFieldsSection: customFieldsSection() })
    expect(screen.getByLabelText('ランク')).toHaveValue('A')
    unmount()
    setup()
    expect(screen.queryByRole('region', { name: 'その他の項目' })).toBeNull()
  })
})

describe('ActivityInspector — アラーム', () => {
  it('オンにすると、期日の 9:00（日本時間）で保存する', () => {
    setup()
    expect(screen.queryByLabelText('アラームの日時')).toBeNull()
    fireEvent.click(screen.getByLabelText('アラーム'))
    expect(handlers.onUpdate).toHaveBeenCalledWith({ is_reminder_set: true, reminder_at: '2026-12-10T09:00:00+09:00' })
  })

  it('期日が無ければ、日本の明日の 9:00 で保存する', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-07T03:00:00Z'))
    try {
      setup({}, todo({ id: 't1', activity_date: null }))
      fireEvent.click(screen.getByLabelText('アラーム'))
      expect(handlers.onUpdate).toHaveBeenCalledWith({ is_reminder_set: true, reminder_at: '2026-12-08T09:00:00+09:00' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('オンのときは日時を出し、直して外れると保存する', () => {
    setup({}, todo({ id: 't1', is_reminder_set: true, reminder_at: '2026-12-10T09:00:00+09:00' }))
    const input = screen.getByLabelText('アラームの日時')
    expect(input).toHaveValue('2026-12-10T09:00')
    fireEvent.change(input, { target: { value: '2026-12-09T17:30' } })
    fireEvent.blur(input)
    expect(handlers.onUpdate).toHaveBeenCalledWith({ reminder_at: '2026-12-09T17:30:00+09:00' })
  })

  it('オンの保存が終わるまでは、日時を変えられない（遅れて届くオンの保存が日時を上書きしないように）', async () => {
    let finish: () => void = () => {}
    handlers.onUpdate.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
    const props = { statuses, owners, related, canEdit: true, canDelete: true, ...handlers }
    const { rerender } = render(<ActivityInspector activity={todo({ id: 't1' })} {...props} />)
    fireEvent.click(screen.getByLabelText('アラーム'))
    // 楽観更新で、日時つきの行に差し替わる
    rerender(<ActivityInspector activity={todo({ id: 't1', is_reminder_set: true, reminder_at: '2026-12-10T09:00:00+09:00' })} {...props} />)
    expect(screen.queryByLabelText('アラームの日時')).toBeNull()
    expect(screen.getByText('2026/12/10 09:00')).toBeInTheDocument()
    await act(async () => finish())
    const input = screen.getByLabelText('アラームの日時')
    fireEvent.change(input, { target: { value: '2026-12-09T17:30' } })
    fireEvent.blur(input)
    expect(handlers.onUpdate).toHaveBeenLastCalledWith({ reminder_at: '2026-12-09T17:30:00+09:00' })
  })

  it('アラームの保存中は、チェックボックスを押しても 2 回目の更新を送らない（遅れて届くオンがオフを上書きしないように）', async () => {
    let finish: () => void = () => {}
    handlers.onUpdate.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
    const props = { statuses, owners, related, canEdit: true, canDelete: true, ...handlers }
    const { rerender } = render(<ActivityInspector activity={todo({ id: 't1' })} {...props} />)
    fireEvent.click(screen.getByLabelText('アラーム'))
    rerender(<ActivityInspector activity={todo({ id: 't1', is_reminder_set: true, reminder_at: '2026-12-10T09:00:00+09:00' })} {...props} />)
    expect(screen.getByLabelText('アラーム')).toBeDisabled()
    fireEvent.click(screen.getByLabelText('アラーム'))
    expect(handlers.onUpdate).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    expect(screen.getByLabelText('アラーム')).not.toBeDisabled()
    fireEvent.click(screen.getByLabelText('アラーム'))
    expect(handlers.onUpdate).toHaveBeenCalledTimes(2)
    expect(handlers.onUpdate).toHaveBeenLastCalledWith({ is_reminder_set: false, reminder_at: null })
  })

  it('アラームの保存中にパネルを閉じて開き直しても、保存が終わるまでチェックボックスを押せない', async () => {
    let finish: () => void = () => {}
    handlers.onUpdate.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
    const props = { statuses, owners, related, canEdit: true, canDelete: true, ...handlers }
    const first = render(<ActivityInspector activity={todo({ id: 't1' })} {...props} />)
    fireEvent.click(screen.getByLabelText('アラーム'))
    first.unmount()
    render(<ActivityInspector activity={todo({ id: 't1', is_reminder_set: true, reminder_at: '2026-12-10T09:00:00+09:00' })} {...props} />)
    expect(screen.getByLabelText('アラーム')).toBeDisabled()
    fireEvent.click(screen.getByLabelText('アラーム'))
    expect(handlers.onUpdate).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    expect(screen.getByLabelText('アラーム')).not.toBeDisabled()
  })

  it('アラームの日時の保存中も、チェックボックスを押しても更新を送らない', async () => {
    let finish: () => void = () => {}
    handlers.onUpdate.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
    setup({}, todo({ id: 't1', is_reminder_set: true, reminder_at: '2026-12-10T09:00:00+09:00' }))
    const input = screen.getByLabelText('アラームの日時')
    fireEvent.change(input, { target: { value: '2026-12-09T17:30' } })
    fireEvent.blur(input)
    expect(handlers.onUpdate).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('アラーム')).toBeDisabled()
    fireEvent.click(screen.getByLabelText('アラーム'))
    expect(handlers.onUpdate).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    expect(screen.getByLabelText('アラーム')).not.toBeDisabled()
  })

  it('オフにすると、時刻も消して保存する', () => {
    setup({}, todo({ id: 't1', is_reminder_set: true, reminder_at: '2026-12-10T09:00:00+09:00' }))
    fireEvent.click(screen.getByLabelText('アラーム'))
    expect(handlers.onUpdate).toHaveBeenCalledWith({ is_reminder_set: false, reminder_at: null })
  })

  it('見るだけの人には入力欄を出さず、日時だけ見せる', () => {
    setup({ canEdit: false }, todo({ id: 't1', is_reminder_set: true, reminder_at: '2026-12-10T09:00:00+09:00' }))
    expect(screen.queryByLabelText('アラーム')).toBeNull()
    expect(screen.getByText('2026/12/10 09:00')).toBeInTheDocument()
  })

  it('行動（Event）にはアラームを出さない', () => {
    setup({}, event({ id: 'e1' }))
    expect(screen.queryByLabelText('アラーム')).toBeNull()
  })
})
