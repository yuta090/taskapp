import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { ActivitySection } from '@/components/crm/ActivitySection'
import { event, todo } from './activityFixtures'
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
const onCreateEvent = vi.fn()

function setup(activities: CrmActivity[], canEdit = true) {
  return render(
    <ActivitySection activities={activities} statusLabels={statusLabels} canEdit={canEdit} onOpen={onOpen} onCreate={onCreate} onCreateEvent={onCreateEvent} />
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

  it('読み込み中・読み込めなかったときは「活動はまだありません」と出さない', () => {
    const { rerender } = render(
      <ActivitySection activities={[]} loading statusLabels={statusLabels} canEdit onOpen={onOpen} onCreate={onCreate} onCreateEvent={onCreateEvent} />
    )
    expect(screen.queryByText('活動はまだありません')).toBeNull()
    expect(screen.getByText('読み込み中…')).toBeTruthy()

    rerender(
      <ActivitySection activities={[]} loadError statusLabels={statusLabels} canEdit onOpen={onOpen} onCreate={onCreate} onCreateEvent={onCreateEvent} />
    )
    expect(screen.queryByText('活動はまだありません')).toBeNull()
    expect(screen.getByText('活動を読み込めませんでした')).toBeTruthy()
  })

  it('未完了を期日の近い順に出し、完了済みは「過去の活動」。期日なしは未完了の最後', () => {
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

  it('「活動を記録」→「ToDo」を選び、件名を入れて Enter で作る。入力欄は閉じる', () => {
    setup([])
    fireEvent.click(screen.getByRole('button', { name: '活動を記録' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'ToDo' }))
    const input = screen.getByLabelText('ToDo の件名')
    fireEvent.change(input, { target: { value: '  電話する  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onCreate).toHaveBeenCalledWith('電話する')
    expect(screen.queryByLabelText('ToDo の件名')).toBeNull()
  })

  it('空の件名・変換確定の Enter では作らない。Escape で閉じる', () => {
    setup([])
    fireEvent.click(screen.getByRole('button', { name: '活動を記録' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'ToDo' }))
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

  describe('行動（Event）を混ぜた時系列', () => {
    // setSystemTime は日本の 2026-12-04 12:00

    it('「今後の予定と期限切れ」と「過去の活動」の 2 つに分ける', () => {
      setup([
        todo({ id: 'done', subject: '済み', is_closed: true, status: 'completed', activity_date: '2026-11-01' }),
        event({ id: 'ev-past', subject: '過去の訪問', start_at: '2026-12-01T10:00:00+09:00' }),
        event({ id: 'ev-next', subject: '来週の打合せ', start_at: '2026-12-08T14:00:00+09:00' }),
        todo({ id: 'open', subject: '見積', activity_date: '2026-12-06' }),
      ])
      const section = screen.getByRole('region', { name: '活動' })
      const upcoming = within(section).getByRole('region', { name: '今後の予定と期限切れ' })
      const past = within(section).getByRole('region', { name: '過去の活動' })
      const idsOf = (el: HTMLElement) => within(el).getAllByRole('button').map((b) => b.getAttribute('data-testid'))
      expect(idsOf(upcoming)).toEqual(['crm-activity-row-open', 'crm-activity-row-ev-next'])
      expect(idsOf(past)).toEqual(['crm-activity-row-ev-past', 'crm-activity-row-done'])
    })

    it('片方が空なら、その見出しを出さない', () => {
      setup([todo({ id: 'open' })])
      expect(screen.getByRole('region', { name: '今後の予定と期限切れ' })).toBeInTheDocument()
      expect(screen.queryByRole('region', { name: '過去の活動' })).toBeNull()
    })

    it('行の先頭に種類のアイコン（ToDo と行動で別）。行動は開始日時「12/8 14:00」、終日は日付だけ', () => {
      setup([
        event({ id: 'ev', subject: '打合せ' }),
        event({ id: 'all', subject: '展示会', is_all_day: true, start_at: '2026-12-09T00:00:00+09:00', end_at: '2026-12-09T00:00:00+09:00' }),
        todo({ id: 't' }),
      ])
      expect(screen.getByTestId('crm-activity-row-ev').querySelector('[data-kind="event"]')).not.toBeNull()
      expect(screen.getByTestId('crm-activity-row-t').querySelector('[data-kind="task"]')).not.toBeNull()
      expect(screen.getByTestId('crm-activity-row-ev')).toHaveTextContent('12/8 14:00')
      expect(screen.getByTestId('crm-activity-row-all')).toHaveTextContent('12/9')
      expect(screen.getByTestId('crm-activity-row-all')).not.toHaveTextContent('12/9 ')
      // 行動には状況の札も期日も出さない
      expect(screen.getByTestId('crm-activity-row-ev').querySelector('[data-due]')).toBeNull()
      expect(screen.getByTestId('crm-activity-row-t')).toHaveTextContent('12/10')
      expect(screen.getByTestId('crm-activity-row-t')).toHaveTextContent('未着手')
    })

    it('行動の行も押すと onOpen に id を渡す。見出しの件数は行動も数える', () => {
      setup([event({ id: 'ev' }), todo({ id: 't' })])
      expect(screen.getByText('活動 (2)')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('crm-activity-row-ev'))
      expect(onOpen).toHaveBeenCalledWith('ev')
    })

    it('「活動を記録」を押すと「ToDo」「行動」のメニューが、その場に開く（モーダルではない）', () => {
      setup([])
      expect(screen.queryByRole('menu')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '活動を記録' }))
      const menu = screen.getByRole('menu')
      expect(within(menu).getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['ToDo', '行動'])
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('「行動」を選び、件名を入れて Enter で onCreateEvent。ToDo は作らない', () => {
      setup([])
      fireEvent.click(screen.getByRole('button', { name: '活動を記録' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '行動' }))
      expect(screen.queryByRole('menu')).toBeNull()
      const input = screen.getByLabelText('行動の件名')
      fireEvent.change(input, { target: { value: '  訪問  ' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(onCreateEvent).toHaveBeenCalledWith('訪問')
      expect(onCreate).not.toHaveBeenCalled()
      expect(screen.queryByLabelText('行動の件名')).toBeNull()
    })

    it('メニューは Escape で閉じる', () => {
      setup([])
      fireEvent.click(screen.getByRole('button', { name: '活動を記録' }))
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it('見るだけの人には、メニューも作成の入口も出さない（行動は見える）', () => {
      setup([event({ id: 'ev' })], false)
      expect(screen.queryByRole('button', { name: '活動を記録' })).toBeNull()
      expect(screen.queryByRole('menu')).toBeNull()
      expect(screen.getByTestId('crm-activity-row-ev')).toBeInTheDocument()
    })
  })
})
