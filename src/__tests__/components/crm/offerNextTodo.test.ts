import { beforeEach, describe, expect, it, vi } from 'vitest'

const toastMock = vi.fn()
vi.mock('sonner', () => ({ toast: (...args: unknown[]) => toastMock(...args) }))

import { offerNextTodo } from '@/components/crm/offerNextTodo'
import type { NextTodoRow } from '@/lib/crm/nextTodo'

function row(over: Partial<NextTodoRow> & { id: string }): NextTodoRow {
  return {
    sobject: 'Task',
    is_closed: false,
    what_opportunity_id: null,
    what_account_id: null,
    account_id: null,
    who_contact_id: null,
    who_lead_id: null,
    ...over,
  }
}

describe('offerNextTodo', () => {
  beforeEach(() => toastMock.mockReset())

  it('同じ関連先に他の未完了が無ければ、押すと関連先と相手を渡す提案を出す', () => {
    const onCreate = vi.fn()
    const done = row({ id: 'a', is_closed: true, what_opportunity_id: 'o1', who_contact_id: 'c1' })
    offerNextTodo({ completed: done, open: [], openReady: true, onCreate })
    expect(toastMock).toHaveBeenCalledTimes(1)
    expect(onCreate).not.toHaveBeenCalled()
    const options = toastMock.mock.calls[0][1] as { action: { label: string; onClick: () => void } }
    expect(options.action.label).toBe('次の ToDo を作る')
    options.action.onClick()
    expect(onCreate).toHaveBeenCalledWith({ what_opportunity_id: 'o1', who_contact_id: 'c1' })
  })

  it('他の未完了があるときは出さない', () => {
    const done = row({ id: 'a', is_closed: true, what_opportunity_id: 'o1' })
    offerNextTodo({ completed: done, open: [row({ id: 'b', what_opportunity_id: 'o1' })], openReady: true, onCreate: vi.fn() })
    expect(toastMock).not.toHaveBeenCalled()
  })

  it('未完了の一覧が読み込み中・取得失敗・上限で切れているときは、判定できないので出さない', () => {
    const done = row({ id: 'a', is_closed: true, what_opportunity_id: 'o1' })
    offerNextTodo({ completed: done, open: [], openReady: false, onCreate: vi.fn() })
    expect(toastMock).not.toHaveBeenCalled()
  })
})
