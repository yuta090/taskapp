import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MyCrmTodosSection } from '@/components/crm/MyCrmTodosSection'
import type { MyCrmTodoGroup } from '@/lib/crm/myTodos'

const todo = (id: string, over: Partial<MyCrmTodoGroup['rows'][number]> = {}) => ({
  id,
  space_id: 's1',
  subject: `件名${id}`,
  activity_date: '2026-12-01',
  is_closed: false,
  created_at: '2026-11-01T00:00:00+09:00',
  priority: null,
  ...over,
})

const groups: MyCrmTodoGroup[] = [
  { id: 'overdue', label: '期限切れ', rows: [todo('a1')] },
  { id: 'none', label: '期日なし', rows: [todo('a2', { activity_date: null, space_id: 's2' })] },
]

describe('MyCrmTodosSection', () => {
  it('件数・期日で分けた見出しと、営業の ToDo の画面へのリンクを出す', () => {
    render(
      <MyCrmTodosSection
        orgId="o1"
        groups={groups}
        spaceNameById={new Map([['s1', '営業A'], ['s2', '営業B']])}
        collapsed={false}
        onToggle={() => {}}
      />
    )
    expect(screen.getByTestId('my-crm-todos-count').textContent).toBe('2件')
    expect(screen.getByText('期限切れ')).toBeTruthy()
    expect(screen.getByText('期日なし')).toBeTruthy()
    const links = screen.getAllByTestId('my-crm-todo-row')
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '/o1/project/s1/crm/todos?todo=a1',
      '/o1/project/s2/crm/todos?todo=a2',
    ])
    expect(links[0].textContent).toContain('件名a1')
    expect(links[0].textContent).toContain('営業A')
    expect(links[0].textContent).toContain('12/01')
  })

  it('畳んでいるときは行を出さず、見出しを押すと onToggle を呼ぶ', () => {
    const onToggle = vi.fn()
    render(<MyCrmTodosSection orgId="o1" groups={groups} spaceNameById={new Map()} collapsed onToggle={onToggle} />)
    expect(screen.queryAllByTestId('my-crm-todo-row')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: /営業の ToDo/ }))
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('ToDo が 0 件なら何も出さない', () => {
    const { container } = render(
      <MyCrmTodosSection orgId="o1" groups={[]} spaceNameById={new Map()} collapsed={false} onToggle={() => {}} />
    )
    expect(container.innerHTML).toBe('')
  })
})
