import { describe, expect, it } from 'vitest'
import { localTimestamp, formatMonthDayJst } from '@/lib/crm/time'

describe('localTimestamp', () => {
  it('手元の時刻を、時差つきの文字列で返す（UTC に変換しない）', () => {
    const d = new Date(2026, 11, 3, 0, 5, 9, 7) // 手元の 2026-12-03 00:05:09.007
    const out = localTimestamp(d)
    expect(out.startsWith('2026-12-03T00:05:09.007')).toBe(true)
    expect(out).toMatch(/[+-]\d{2}:\d{2}$/)
  })

  it('同じ時刻を指す（Date に戻すと元の時刻になる）', () => {
    const d = new Date(2026, 0, 1, 23, 59, 59, 999)
    expect(new Date(localTimestamp(d)).getTime()).toBe(d.getTime())
  })
})

describe('formatMonthDayJst', () => {
  it('日本時間の月/日にする（UTC の前日 15 時 = 日本の朝 0 時は、日本の日付になる）', () => {
    expect(formatMonthDayJst('2026-11-30T15:00:00.000Z')).toBe('12/01')
  })

  it('時差つきの文字列でも日本時間の日付', () => {
    expect(formatMonthDayJst('2026-12-01T09:30:00+09:00')).toBe('12/01')
  })

  it('読めない値は空', () => {
    expect(formatMonthDayJst('')).toBe('')
    expect(formatMonthDayJst('xx')).toBe('')
  })
})
