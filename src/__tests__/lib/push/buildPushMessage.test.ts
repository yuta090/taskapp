import { describe, it, expect } from 'vitest'
import { buildPushMessage, type PushNotificationRow } from '@/lib/push/buildPushMessage'

function makeRow(overrides: Partial<PushNotificationRow> = {}): PushNotificationRow {
  return {
    id: 'notif-1',
    org_id: 'org-1',
    space_id: 'space-1',
    type: 'ball_passed',
    payload: {},
    ...overrides,
  }
}

describe('buildPushMessage', () => {
  it('labels ball_passed', () => {
    const msg = buildPushMessage(makeRow({ type: 'ball_passed' }), 'internal')
    expect(msg.title).toBe('ボールがあなたに渡されました')
  })

  it('labels review_request', () => {
    const msg = buildPushMessage(makeRow({ type: 'review_request' }), 'internal')
    expect(msg.title).toBe('承認依頼が届きました')
  })

  it('labels review_approved', () => {
    const msg = buildPushMessage(makeRow({ type: 'review_approved' }), 'internal')
    expect(msg.title).toBe('社内承認が承認されました')
  })

  it('builds a task deep link for review_approved when task_id is present', () => {
    const msg = buildPushMessage(
      makeRow({ type: 'review_approved', payload: { task_id: 'task-1' } }),
      'internal'
    )
    expect(msg.url).toBe('/org-1/project/space-1?task=task-1')
  })

  // 回帰: 承認者が複数いるとき、1人目が承認しただけでも見出しが固定文言のまま
  // 「社内承認が承認されました」になり、そろっていないのにそろった印象を与えていた。
  describe('review_approved の見出し（進み具合込みの payload.title）', () => {
    it('一部の承認者が承認しただけのときは、誰が承認したかの title を見出しに使う', () => {
      const msg = buildPushMessage(
        makeRow({
          type: 'review_approved',
          payload: { title: '田中さんが承認しました: 「見積書の作成」' },
        }),
        'internal'
      )
      expect(msg.title).toBe('田中さんが承認しました: 「見積書の作成」')
    })

    it('全員そろったときは、そろったことが分かる title を見出しに使う', () => {
      const msg = buildPushMessage(
        makeRow({
          type: 'review_approved',
          payload: { title: '社内承認がそろいました: 「見積書の作成」' },
        }),
        'internal'
      )
      expect(msg.title).toBe('社内承認がそろいました: 「見積書の作成」')
    })

    it('title が無ければ、従来どおりの固定文言にフォールバックする', () => {
      const msg = buildPushMessage(makeRow({ type: 'review_approved', payload: {} }), 'internal')
      expect(msg.title).toBe('社内承認が承認されました')
    })
  })

  it('labels client_approved', () => {
    const msg = buildPushMessage(makeRow({ type: 'client_approved' }), 'internal')
    expect(msg.title).toBe('相手先が承認しました')
  })

  it('labels confirmation_request', () => {
    const msg = buildPushMessage(makeRow({ type: 'confirmation_request' }), 'client')
    expect(msg.title).toBe('確認依頼が届きました')
  })

  it('labels urgent_confirmation', () => {
    const msg = buildPushMessage(makeRow({ type: 'urgent_confirmation' }), 'client')
    expect(msg.title).toBe('至急の確認依頼があります')
  })

  it('labels task_assigned', () => {
    const msg = buildPushMessage(makeRow({ type: 'task_assigned' }), 'internal')
    expect(msg.title).toBe('タスクが割り当てられました')
  })

  it('labels spec_decision_needed', () => {
    const msg = buildPushMessage(makeRow({ type: 'spec_decision_needed' }), 'internal')
    expect(msg.title).toBe('仕様の決定が必要です')
  })

  it('labels comment_added', () => {
    const msg = buildPushMessage(makeRow({ type: 'comment_added' }), 'internal')
    expect(msg.title).toBe('タスクにコメントが付きました')
  })

  it('labels mention', () => {
    const msg = buildPushMessage(makeRow({ type: 'mention' }), 'internal')
    expect(msg.title).toBe('コメントであなたが呼ばれました')
  })

  it('falls back to a generic title for unknown types', () => {
    const msg = buildPushMessage(makeRow({ type: 'something_unknown' }), 'internal')
    expect(msg.title).toBe('新しい通知があります')
  })

  it('uses payload.message as the body', () => {
    const msg = buildPushMessage(makeRow({ payload: { message: 'タスクAを確認してください' } }), 'internal')
    expect(msg.body).toBe('タスクAを確認してください')
  })

  it('falls back to an empty body when there is no message', () => {
    const msg = buildPushMessage(makeRow({ payload: {} }), 'internal')
    expect(msg.body).toBe('')
  })

  it('builds an internal deep link when task_id is present', () => {
    const msg = buildPushMessage(makeRow({ payload: { task_id: 'task-1' } }), 'internal')
    expect(msg.url).toBe('/org-1/project/space-1?task=task-1')
  })

  it('falls back to /inbox for internal recipients without a task_id', () => {
    const msg = buildPushMessage(makeRow({ payload: {} }), 'internal')
    expect(msg.url).toBe('/inbox')
  })

  it('builds a portal task link when task_id is present for client recipients', () => {
    const msg = buildPushMessage(makeRow({ payload: { task_id: 'task-1' } }), 'client')
    expect(msg.url).toBe('/portal/task/task-1')
  })

  it('falls back to /portal for client recipients without a task_id', () => {
    const msg = buildPushMessage(makeRow({ payload: {} }), 'client')
    expect(msg.url).toBe('/portal')
  })

  it('tags the message with the notification id', () => {
    const msg = buildPushMessage(makeRow({ id: 'notif-42' }), 'internal')
    expect(msg.tag).toBe('taskapp-notif-42')
  })

  // Regression: scheduling_reminder / scheduling_proposal_expired notifications
  // have no task_id, so without this the push url fell back to /inbox or
  // /portal — a dead end that never reaches the scheduling response screen.
  describe('scheduling notification links', () => {
    it('uses payload.link as the url for scheduling_reminder (internal)', () => {
      const msg = buildPushMessage(
        makeRow({ type: 'scheduling_reminder', payload: { link: '/org-1/project/space-1/meetings?proposal=p1' } }),
        'internal'
      )
      expect(msg.url).toBe('/org-1/project/space-1/meetings?proposal=p1')
    })

    it('uses payload.link as the url for scheduling_reminder (client)', () => {
      const msg = buildPushMessage(
        makeRow({ type: 'scheduling_reminder', payload: { link: '/portal/scheduling' } }),
        'client'
      )
      expect(msg.url).toBe('/portal/scheduling')
    })

    it('uses payload.link as the url for scheduling_proposal_expired', () => {
      const msg = buildPushMessage(
        makeRow({ type: 'scheduling_proposal_expired', payload: { link: '/org-1/project/space-1/meetings?proposal=p1' } }),
        'internal'
      )
      expect(msg.url).toBe('/org-1/project/space-1/meetings?proposal=p1')
    })

    it('falls back to the default url when scheduling payload has no link', () => {
      const msg = buildPushMessage(makeRow({ type: 'scheduling_reminder', payload: {} }), 'internal')
      expect(msg.url).toBe('/inbox')
    })
  })

  // The push url ends up in a service-worker notificationclick handler that
  // navigates the browser to it, so an unsafe link (external host, javascript:
  // scheme, etc.) must never reach there — it falls back to the same default
  // as "no link at all".
  describe('unsafe payload.link', () => {
    it('falls back to the default url for an absolute external URL (internal)', () => {
      const msg = buildPushMessage(
        makeRow({ type: 'scheduling_reminder', payload: { link: 'https://evil.example.com' } }),
        'internal'
      )
      expect(msg.url).toBe('/inbox')
    })

    it('falls back to the default url for a protocol-relative URL (client)', () => {
      const msg = buildPushMessage(
        makeRow({ type: 'file_uploaded', payload: { link: '//evil.example.com' } }),
        'client'
      )
      expect(msg.url).toBe('/portal')
    })

    it('falls back to the default url for a javascript: URL', () => {
      const msg = buildPushMessage(
        makeRow({ type: 'invite_accepted', payload: { link: 'javascript:alert(1)' } }),
        'internal'
      )
      expect(msg.url).toBe('/inbox')
    })
  })

  // file_uploaded has no fixed title (unlike ball_passed etc.) — it needs the
  // uploader name and file name baked in, since a push notification must stand
  // on its own outside the app.
  describe('file_uploaded notifications', () => {
    it('builds a dynamic title from uploader_name and file_name', () => {
      const msg = buildPushMessage(
        makeRow({
          type: 'file_uploaded',
          payload: { uploader_name: '山田太郎', file_name: '見積書.pdf' },
        }),
        'internal'
      )
      expect(msg.title).toBe('山田太郎さんが資料をアップロードしました: 見積書.pdf')
    })

    it('uses payload.link as the url', () => {
      const msg = buildPushMessage(
        makeRow({
          type: 'file_uploaded',
          payload: { link: '/org-1/project/space-1/files' },
        }),
        'internal'
      )
      expect(msg.url).toBe('/org-1/project/space-1/files')
    })
  })

  // invite_accepted の in_app 通知は task_id を持たず payload.link
  // (/<orgId>/project/<spaceId>/settings) が唯一の遷移先のため、これが無いと
  // 常にフォールバック(/inbox 等)に落ちてしまう。
  describe('invite_accepted notifications', () => {
    it('labels invite_accepted', () => {
      const msg = buildPushMessage(makeRow({ type: 'invite_accepted' }), 'internal')
      expect(msg.title).toBe('招待が承諾されました')
    })

    it('uses payload.link as the url', () => {
      const msg = buildPushMessage(
        makeRow({
          type: 'invite_accepted',
          payload: { link: '/org-1/project/space-1/settings' },
        }),
        'internal'
      )
      expect(msg.url).toBe('/org-1/project/space-1/settings')
    })
  })

  // CRM の ToDo の通知は task_id を持たず payload.link（/<orgId>/project/<spaceId>/crm/todos?todo=...）が行き先。
  // 見出しは件名（payload.subject）入りにして、プッシュだけ見ても何の ToDo か分かるようにする。
  describe('CRM の ToDo の通知', () => {
    it('アラームの見出しに件名を入れる', () => {
      const msg = buildPushMessage(
        makeRow({ type: 'crm_todo_reminder', payload: { subject: '見積を送る' } }),
        'internal'
      )
      expect(msg.title).toBe('ToDo のアラーム: 見積を送る')
    })

    it('期日の見出しに件名を入れる', () => {
      const msg = buildPushMessage(
        makeRow({ type: 'crm_todo_due', payload: { subject: '見積を送る' } }),
        'internal'
      )
      expect(msg.title).toBe('今日が期日の ToDo: 見積を送る')
    })

    it('本文は payload.message（件名）を使わず、期日があれば「期日: YYYY/MM/DD」', () => {
      const msg = buildPushMessage(
        makeRow({
          type: 'crm_todo_due',
          payload: { subject: '見積を送る', message: '見積を送る', activity_date: '2026-12-08' },
        }),
        'internal'
      )
      expect(msg.title).toBe('今日が期日の ToDo: 見積を送る')
      expect(msg.body).toBe('期日: 2026/12/08')
    })

    it('期日が無ければ本文は空（件名を二重に出さない）', () => {
      const msg = buildPushMessage(
        makeRow({ type: 'crm_todo_reminder', payload: { subject: '見積を送る', message: '見積を送る' } }),
        'internal'
      )
      expect(msg.body).toBe('')
    })

    it('payload.link を行き先にする', () => {
      const msg = buildPushMessage(
        makeRow({
          type: 'crm_todo_due',
          payload: { subject: 'a', link: '/org-1/project/space-1/crm/todos?todo=act-1' },
        }),
        'internal'
      )
      expect(msg.url).toBe('/org-1/project/space-1/crm/todos?todo=act-1')
    })
  })
})
