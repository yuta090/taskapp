import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { ActivityInspector } from '@/components/crm/ActivityInspector'
import { todo } from './activityFixtures'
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

beforeEach(() => vi.clearAllMocks())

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
