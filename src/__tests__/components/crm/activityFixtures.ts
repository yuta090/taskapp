import type { CrmActivity } from '@/types/database'

/** 活動（ToDo）のテスト用の行 */
export function todo(over: Partial<CrmActivity> & { id: string }): CrmActivity {
  return {
    space_id: 's1',
    org_id: 'o1',
    sf_id: null,
    custom_fields: {},
    created_by: 'u1',
    updated_by: 'u1',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    sobject: 'Task',
    subject: '見積もりを送る',
    description: '',
    owner_id: 'u1',
    who_contact_id: null,
    who_lead_id: null,
    what_account_id: null,
    what_opportunity_id: 'o-1',
    account_id: 'a1',
    activity_date: '2026-12-10',
    status: 'not_started',
    priority: null,
    task_subtype: null,
    call_type: null,
    is_closed: false,
    completed_at: null,
    is_reminder_set: false,
    reminder_at: null,
    start_at: null,
    end_at: null,
    is_all_day: false,
    location: null,
    ...over,
  } as CrmActivity
}

/** 行動（Event）のテスト用の行。期日・状況は持たない */
export function event(over: Partial<CrmActivity> & { id: string }): CrmActivity {
  return todo({
    sobject: 'Event',
    subject: '打ち合わせ',
    activity_date: null,
    status: null,
    start_at: '2026-12-08T14:00:00+09:00',
    end_at: '2026-12-08T15:00:00+09:00',
    ...over,
  })
}
