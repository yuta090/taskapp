import { describe, expect, it } from 'vitest'
import { inboxDestination, mergeNewestFirst, toInboxItem, type InboxRow } from './inbox'

function row(over: Partial<InboxRow>): InboxRow {
  return {
    id: 'n1',
    org_id: 'o1',
    space_id: 's1',
    type: 'ball_passed',
    payload: { task_id: 't1', message: '「ロゴ案」のボールが渡されました' },
    created_at: '2026-09-28T01:00:00Z',
    read_at: null,
    actioned_at: null,
    spaces: { name: 'A社サイト' },
    ...over,
  }
}

describe('toInboxItem', () => {
  it('Web のプッシュ通知と同じ見出し・本文にする', () => {
    const item = toInboxItem(row({}))
    expect(item.title).toBe('ボールがあなたに渡されました')
    expect(item.body).toBe('「ロゴ案」のボールが渡されました')
  })
  it('開く先のタスクとプロジェクト名を持つ', () => {
    const item = toInboxItem(row({}))
    expect(item.taskId).toBe('t1')
    expect(item.spaceName).toBe('A社サイト')
  })
  it('CRM の ToDo の通知は件名入りの見出しで、通知詳細に進み、Web で ToDo を開ける', () => {
    const item = toInboxItem(
      row({
        type: 'crm_todo_due',
        payload: { subject: '見積を送る', message: '見積を送る', activity_date: '2026-12-08', link: '/o1/project/s1/crm/todos?todo=a1' },
      }),
    )
    expect(item.title).toBe('今日が期日の ToDo: 見積を送る')
    expect(item.body).toBe('期日: 2026/12/08')
    expect(item.taskId).toBeNull()
    expect(item.needsAction).toBe(false)
    expect(item.webPath).toBe('/o1/project/s1/crm/todos?todo=a1')
  })
  it('未読・対応待ちを見分ける', () => {
    expect(toInboxItem(row({})).unread).toBe(true)
    expect(toInboxItem(row({ read_at: '2026-09-28T02:00:00Z' })).unread).toBe(false)
    expect(toInboxItem(row({})).needsAction).toBe(true)
    expect(toInboxItem(row({ actioned_at: '2026-09-28T02:00:00Z' })).needsAction).toBe(false)
    expect(toInboxItem(row({ type: 'comment_added' })).needsAction).toBe(false)
  })
  it('タスクに結びつかない通知は taskId が null', () => {
    expect(toInboxItem(row({ type: 'invite_accepted', payload: {} })).taskId).toBeNull()
  })
  it('Web で開ける行き先を持つ（タスクに結びつく通知はタスクのページ）', () => {
    expect(toInboxItem(row({})).webPath).toBe('/o1/project/s1?task=t1')
  })
  it('Web の行き先が無い通知は webPath が null にならず、安全な既定のページになる', () => {
    expect(toInboxItem(row({ type: 'invite_accepted', payload: {} })).webPath).toBe('/inbox')
  })
})

describe('inboxDestination', () => {
  it('taskId があればタスクを開く', () => {
    expect(inboxDestination({ id: 'n1', taskId: 't1' })).toEqual({ kind: 'task', taskId: 't1' })
  })
  it('taskId が無ければ通知の詳細を開く', () => {
    expect(inboxDestination({ id: 'n1', taskId: null })).toEqual({ kind: 'notification', id: 'n1' })
  })
})

describe('mergeNewestFirst', () => {
  it('新着と未読の両方にある通知は1件にまとめ、新しい順に並べる', () => {
    const a = row({ id: 'a', created_at: '2026-09-28T01:00:00Z' })
    const b = row({ id: 'b', created_at: '2026-09-28T03:00:00Z' })
    const c = row({ id: 'c', created_at: '2026-09-27T01:00:00Z' })
    expect(mergeNewestFirst([a, b], [a, c]).map((n) => n.id)).toEqual(['b', 'a', 'c'])
  })
})
