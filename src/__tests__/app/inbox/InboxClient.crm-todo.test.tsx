import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import InboxClient from '@/app/(internal)/inbox/InboxClient'
import type { NotificationWithPayload } from '@/lib/hooks/useNotifications'

/**
 * crm_todo_due: 見出しに件名が入っているので、一覧の本文に payload.message（件名）を出して二重にしない。
 * 本文は「期日: YYYY/MM/DD」か空。
 */

const notifications: NotificationWithPayload[] = [
  {
    id: 'n1',
    org_id: 'org-1',
    space_id: 'space-1',
    to_user_id: 'user-1',
    channel: 'in_app',
    type: 'crm_todo_due',
    dedupe_key: 'dedupe-1',
    payload: {
      subject: '見積を送る',
      message: '見積を送る',
      activity_date: '2026-12-08',
      link: '/org-1/project/space-1/crm/todos?todo=a1',
    },
    created_at: '2026-12-07T00:00:00',
    read_at: null,
    actioned_at: null,
  } as NotificationWithPayload,
]

vi.mock('@/lib/hooks/useAnnouncements', () => ({
  useAnnouncements: () => ({
    announcements: [],
    unreadCount: 0,
    markAsRead: vi.fn(),
    markAllAsRead: vi.fn(),
  }),
}))

vi.mock('@/lib/hooks/useNotifications', () => ({
  useNotifications: () => ({
    notifications,
    loading: false,
    error: null,
    fetchNotifications: vi.fn(),
    markAsRead: vi.fn(),
    markAsActioned: vi.fn(),
    markAllAsRead: vi.fn(),
  }),
}))

vi.mock('@/lib/hooks/useUnreadNotificationCount', () => ({
  useUnreadNotificationCount: () => ({ count: 0, pendingCount: 0, loading: false, error: null, refresh: vi.fn() }),
}))

vi.mock('@/components/layout', () => ({
  useInspector: () => ({ setInspector: vi.fn() }),
}))

vi.mock('@/components/notification/NotificationInspector', () => ({
  NotificationInspector: () => null,
}))

describe('InboxClient — CRM の ToDo の通知', () => {
  it('件名は見出しの 1 か所だけ。本文は「期日: YYYY/MM/DD」', () => {
    render(<InboxClient />)
    expect(screen.getByText('今日が期日の ToDo: 見積を送る')).toBeInTheDocument()
    expect(screen.queryByText('見積を送る')).not.toBeInTheDocument()
    expect(screen.getByText('期日: 2026/12/08')).toBeInTheDocument()
  })
})
