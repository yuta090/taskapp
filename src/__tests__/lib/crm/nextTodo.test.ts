import { describe, expect, it } from 'vitest'
import { nextTodoSuggestion, NEXT_TODO_SUBJECT, type NextTodoRow } from '@/lib/crm/nextTodo'

function row(over: Partial<NextTodoRow> & { id: string }): NextTodoRow {
  return {
    sobject: 'Task',
    is_closed: false,
    what_opportunity_id: null,
    what_account_id: null,
    who_contact_id: null,
    who_lead_id: null,
    ...over,
  }
}

describe('nextTodoSuggestion（完了したあとの「次の ToDo を作る」）', () => {
  it('同じ商談に未完了の ToDo が他に無ければ、商談と相手を引き継ぐ', () => {
    const done = row({ id: 'a', is_closed: true, what_opportunity_id: 'o1', what_account_id: 'ac1', who_contact_id: 'c1' })
    expect(nextTodoSuggestion(done, [done])).toEqual({
      what_opportunity_id: 'o1',
      what_account_id: 'ac1',
      who_contact_id: 'c1',
    })
  })

  it('リードの ToDo は who_lead_id を引き継ぐ', () => {
    const done = row({ id: 'a', is_closed: true, who_lead_id: 'l1' })
    expect(nextTodoSuggestion(done, [done])).toEqual({ who_lead_id: 'l1' })
  })

  it('同じ商談に別の未完了の ToDo があれば出さない', () => {
    const done = row({ id: 'a', is_closed: true, what_opportunity_id: 'o1' })
    const other = row({ id: 'b', what_opportunity_id: 'o1' })
    expect(nextTodoSuggestion(done, [done, other])).toBeNull()
  })

  it('同じ取引先・リードに別の未完了の ToDo があれば出さない', () => {
    const done = row({ id: 'a', is_closed: true, what_account_id: 'ac1' })
    expect(nextTodoSuggestion(done, [row({ id: 'b', what_account_id: 'ac1' })])).toBeNull()
    const lead = row({ id: 'c', is_closed: true, who_lead_id: 'l1' })
    expect(nextTodoSuggestion(lead, [row({ id: 'd', who_lead_id: 'l1' })])).toBeNull()
  })

  it('別の関連先の未完了・同じ関連先の完了済み・行動は数えない', () => {
    const done = row({ id: 'a', is_closed: true, what_opportunity_id: 'o1' })
    const others = [
      row({ id: 'b', what_opportunity_id: 'o2' }),
      row({ id: 'c', what_opportunity_id: 'o1', is_closed: true }),
      row({ id: 'd', what_opportunity_id: 'o1', sobject: 'Event' }),
    ]
    expect(nextTodoSuggestion(done, others)).toEqual({ what_opportunity_id: 'o1' })
  })

  it('完了した ToDo 自身が未完了のまま一覧に残っていても数えない', () => {
    const done = row({ id: 'a', is_closed: true, what_opportunity_id: 'o1' })
    expect(nextTodoSuggestion(done, [row({ id: 'a', what_opportunity_id: 'o1' })])).toEqual({ what_opportunity_id: 'o1' })
  })

  it('関連先（商談・取引先・リード）が無い ToDo、行動、閉じていないものでは出さない', () => {
    expect(nextTodoSuggestion(row({ id: 'a', is_closed: true, who_contact_id: 'c1' }), [])).toBeNull()
    expect(nextTodoSuggestion(row({ id: 'a', is_closed: true, sobject: 'Event', what_opportunity_id: 'o1' }), [])).toBeNull()
    expect(nextTodoSuggestion(row({ id: 'a', is_closed: false, what_opportunity_id: 'o1' }), [])).toBeNull()
  })

  it('作る ToDo の仮の件名がある', () => {
    expect(NEXT_TODO_SUBJECT).not.toBe('')
  })
})
