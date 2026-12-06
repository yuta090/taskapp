import { describe, expect, it } from 'vitest'
import { defaultReminderAt, reminderPatch } from '@/lib/crm/todoReminder'

describe('defaultReminderAt（アラームの既定の時刻）', () => {
  const now = new Date('2026-12-07T03:00:00Z') // 日本は 12/7 12:00

  it('期日があれば、その日の 9:00（日本時間）', () => {
    expect(defaultReminderAt('2026-12-10', now)).toBe('2026-12-10T09:00:00+09:00')
  })
  it('期日が無ければ、日本の明日の 9:00', () => {
    expect(defaultReminderAt(null, now)).toBe('2026-12-08T09:00:00+09:00')
  })
  it('UTC では前日でも、日本の日付で明日を数える（UTC 23:30 = 日本は翌 8:30）', () => {
    expect(defaultReminderAt(null, new Date('2026-12-06T23:30:00Z'))).toBe('2026-12-08T09:00:00+09:00')
  })
  it('月末・年末をまたぐ', () => {
    expect(defaultReminderAt(null, new Date('2026-12-31T03:00:00Z'))).toBe('2027-01-01T09:00:00+09:00')
  })
  it('読めない期日は無いものとして扱う', () => {
    expect(defaultReminderAt('', now)).toBe('2026-12-08T09:00:00+09:00')
    expect(defaultReminderAt('abc', now)).toBe('2026-12-08T09:00:00+09:00')
  })
})

describe('reminderPatch（オン・オフで保存する値）', () => {
  const now = new Date('2026-12-07T03:00:00Z')
  it('オンにすると、既定の時刻つきで保存する', () => {
    expect(reminderPatch(true, '2026-12-10', now)).toEqual({ is_reminder_set: true, reminder_at: '2026-12-10T09:00:00+09:00' })
  })
  it('オフにすると、時刻も消す', () => {
    expect(reminderPatch(false, '2026-12-10', now)).toEqual({ is_reminder_set: false, reminder_at: null })
  })
})
