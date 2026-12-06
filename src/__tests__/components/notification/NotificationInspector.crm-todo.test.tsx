import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { NotificationInspector } from '@/components/notification/NotificationInspector'
import type { NotificationWithPayload } from '@/lib/hooks/useNotifications'

/**
 * crm_todo_reminder / crm_todo_due: 見出しに件名が入っているので、本文に payload.message（件名）を出して二重にしない。
 * 本文は「期日: YYYY/MM/DD」か空。
 */

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: vi.fn(),
    auth: { getUser: vi.fn(() => Promise.resolve({ data: { user: null } })) },
  }),
}))

function makeNotification(overrides: Partial<NotificationWithPayload> = {}): NotificationWithPayload {
  return {
    id: 'n1',
    org_id: 'org-1',
    space_id: 'space-1',
    to_user_id: 'user-1',
    channel: 'in_app',
    type: 'crm_todo_due',
    dedupe_key: 'dedupe-1',
    payload: {},
    created_at: '2026-12-07T00:00:00',
    read_at: null,
    actioned_at: null,
    ...overrides,
  } as NotificationWithPayload
}

const noop = () => {}

function renderInspector(notification: NotificationWithPayload) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <NotificationInspector
        notification={notification}
        onClose={noop}
        onMarkAsRead={noop}
        onNavigate={noop}
        hasPrev={false}
        hasNext={false}
      />
    </QueryClientProvider>
  )
}

describe('NotificationInspector — CRM の ToDo の通知', () => {
  it('件名は見出しの 1 か所だけ。本文は「期日: YYYY/MM/DD」', () => {
    renderInspector(
      makeNotification({
        payload: { subject: '見積を送る', message: '見積を送る', activity_date: '2026-12-08', link: '/org-1/project/space-1/crm/todos?todo=a1' },
      })
    )
    expect(screen.getByText('今日が期日の ToDo: 見積を送る')).toBeInTheDocument()
    expect(screen.queryByText('見積を送る')).not.toBeInTheDocument()
    expect(screen.getByText('期日: 2026/12/08')).toBeInTheDocument()
  })

  it('期日が無ければ本文は空で、件名は出ない', () => {
    renderInspector(makeNotification({ type: 'crm_todo_reminder', payload: { subject: '見積を送る', message: '見積を送る' } }))
    expect(screen.getByText('ToDo のアラーム: 見積を送る')).toBeInTheDocument()
    expect(screen.queryByText('見積を送る')).not.toBeInTheDocument()
  })
})
