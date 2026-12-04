import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { ActivitySection } from '@/components/crm/ActivitySection'
import { todo } from './activityFixtures'
import type { CrmActivity } from '@/types/database'

/**
 * 取引先・責任者・商談の Inspector に出す「活動」の節。
 * 未完了を期日の近い順に、完了済みは後ろに出す。行を押すと活動の Inspector へ、「＋」で件名を入れて ToDo を作る。
 */

const statusLabels = new Map([
  ['not_started', '未着手'],
  ['completed', '完了'],
])

const onOpen = vi.fn()
const onCreate = vi.fn()

function setup(activities: CrmActivity[], canEdit = true) {
  return render(
    <ActivitySection activities={activities} statusLabels={statusLabels} canEdit={canEdit} onOpen={onOpen} onCreate={onCreate} />
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-04T03:00:00Z'))
})
afterEach(() => vi.useRealTimers())

describe('ActivitySection', () => {
  it('件数つきの見出しと、件名・期日（月/日）・状況の表示名を出す', () => {
    setup([todo({ id: 't1' })])
    const section = screen.getByRole('region', { name: '活動' })
    expect(within(section).getByText('活動 (1)')).toBeInTheDocument()
    const row = within(section).getByRole('button', { name: /見積もりを送る/ })
    expect(row).toHaveTextContent('12/10')
    expect(row).toHaveTextContent('未着手')
  })

  it('未完了を期日の近い順に出し、完了済みは後ろ。期日なしは未完了の最後', () => {
    setup([
      todo({ id: 'done', subject: '済み', is_closed: true, status: 'completed', activity_date: '2026-11-01' }),
      todo({ id: 'none', subject: '期日なし', activity_date: null }),
      todo({ id: 'late', subject: '遅い', activity_date: '2026-12-20' }),
      todo({ id: 'soon', subject: '近い', activity_date: '2026-12-05' }),
    ])
    const order = within(screen.getByRole('region', { name: '活動' }))
      .getAllByRole('button', { name: /^(済み|期日なし|遅い|近い)/ })
      .map((b) => b.getAttribute('data-testid'))
    expect(order).toEqual(['crm-activity-row-soon', 'crm-activity-row-late', 'crm-activity-row-none', 'crm-activity-row-done'])
  })

  it('期限切れの期日は赤、完了済みは赤にしない', () => {
    setup([
      todo({ id: 'over', activity_date: '2026-12-01' }),
      todo({ id: 'done', is_closed: true, status: 'completed', activity_date: '2026-12-01' }),
    ])
    expect(screen.getByTestId('crm-activity-row-over').querySelector('[data-due]')).toHaveClass('text-red-600')
    expect(screen.getByTestId('crm-activity-row-done').querySelector('[data-due]')).not.toHaveClass('text-red-600')
  })

  it('行を押すと onOpen に id を渡す', () => {
    setup([todo({ id: 't1' })])
    fireEvent.click(screen.getByTestId('crm-activity-row-t1'))
    expect(onOpen).toHaveBeenCalledWith('t1')
  })

  it('0 件のときは案内を出す', () => {
    setup([])
    expect(screen.getByText('活動はまだありません')).toBeInTheDocument()
  })

  it('「活動を記録」を押して件名を入れて Enter で作る。入力欄は閉じる', () => {
    setup([])
    fireEvent.click(screen.getByRole('button', { name: '活動を記録' }))
    const input = screen.getByLabelText('ToDo の件名')
    fireEvent.change(input, { target: { value: '  電話する  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onCreate).toHaveBeenCalledWith('電話する')
    expect(screen.queryByLabelText('ToDo の件名')).toBeNull()
  })

  it('空の件名・変換確定の Enter では作らない。Escape で閉じる', () => {
    setup([])
    fireEvent.click(screen.getByRole('button', { name: '活動を記録' }))
    const input = screen.getByLabelText('ToDo の件名')
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.change(input, { target: { value: 'にほん' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(onCreate).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByLabelText('ToDo の件名')).toBeNull()
  })

  it('見るだけの人には「活動を記録」を出さない', () => {
    setup([todo({ id: 't1' })], false)
    expect(screen.queryByRole('button', { name: '活動を記録' })).toBeNull()
  })
})
