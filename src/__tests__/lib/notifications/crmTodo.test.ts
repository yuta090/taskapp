import { describe, it, expect } from 'vitest'
import { crmTodoNotificationTitle, crmTodoNotificationBody } from '@/lib/notifications/crmTodo'
import { categorizeNotificationType, buildDigest, DEFAULT_NOTIFICATION_EMAIL_PREFS } from '@/lib/notifications/digest'
import { getNotificationTypeLabel } from '@/lib/notifications/labels'

describe('crmTodoNotificationTitle', () => {
  it('アラームは「ToDo のアラーム: 件名」', () => {
    expect(crmTodoNotificationTitle('crm_todo_reminder', { subject: '見積を送る' })).toBe('ToDo のアラーム: 見積を送る')
  })
  it('期日は「今日が期日の ToDo: 件名」', () => {
    expect(crmTodoNotificationTitle('crm_todo_due', { subject: '見積を送る' })).toBe('今日が期日の ToDo: 見積を送る')
  })
  it('件名が無い・空のときは件名なしの文面', () => {
    expect(crmTodoNotificationTitle('crm_todo_due', {})).toBe('今日が期日の ToDo')
    expect(crmTodoNotificationTitle('crm_todo_reminder', { subject: '' })).toBe('ToDo のアラーム')
    expect(crmTodoNotificationTitle('crm_todo_reminder', null)).toBe('ToDo のアラーム')
  })
  it('ほかの種類は null', () => {
    expect(crmTodoNotificationTitle('task_assigned', { subject: 'x' })).toBeNull()
  })
})

describe('crmTodoNotificationBody', () => {
  it('期日があれば「期日: YYYY/MM/DD」。件名は見出しに入っているので本文には出さない', () => {
    expect(crmTodoNotificationBody('crm_todo_due', { subject: '見積を送る', message: '見積を送る', activity_date: '2026-12-08' })).toBe(
      '期日: 2026/12/08',
    )
    expect(crmTodoNotificationBody('crm_todo_reminder', { message: '見積を送る', activity_date: '2026-12-08' })).toBe('期日: 2026/12/08')
  })
  it('期日が無い・日付の形でないときは空（payload.message は使わない）', () => {
    expect(crmTodoNotificationBody('crm_todo_due', { message: '見積を送る' })).toBe('')
    expect(crmTodoNotificationBody('crm_todo_due', { message: 'x', activity_date: 'あした' })).toBe('')
    expect(crmTodoNotificationBody('crm_todo_due', null)).toBe('')
  })
  it('ほかの種類は null', () => {
    expect(crmTodoNotificationBody('task_assigned', { message: 'x' })).toBeNull()
  })
})

describe('CRM の ToDo の通知の登録', () => {
  it('日本語名がある（英語のまま出ない）', () => {
    expect(getNotificationTypeLabel('crm_todo_reminder')).not.toBe('通知')
    expect(getNotificationTypeLabel('crm_todo_due')).not.toBe('通知')
  })
  it('まとめメールは「担当タスク」のカテゴリで、件名入りの見出しになる', () => {
    expect(categorizeNotificationType('crm_todo_reminder')).toBe('task_assigned')
    expect(categorizeNotificationType('crm_todo_due')).toBe('task_assigned')
    const digest = buildDigest(
      [{ type: 'crm_todo_due', payload: { subject: '見積を送る' }, created_at: '2026-12-07T00:00:00Z' }],
      DEFAULT_NOTIFICATION_EMAIL_PREFS,
    )
    expect(digest?.sections[0].items[0].title).toBe('今日が期日の ToDo: 見積を送る')
  })
})
