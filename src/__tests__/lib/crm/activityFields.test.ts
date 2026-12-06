import { describe, expect, it } from 'vitest'
import {
  ACTIVITY_PRIORITIES,
  activityAccountId,
  TODO_GROUPS,
  closedStatusOf,
  defaultEventRange,
  defaultTodoStatusOf,
  formatDueMonthDay,
  formatEventStart,
  fromJstInputValue,
  plusHours,
  groupTodosByDue,
  shiftEnd,
  sortedStatuses,
  sortDoneActivities,
  sortOpenTodos,
  splitActivityTimeline,
  toJstInputValue,
  withDerivedActivity,
  type TodoGroupRow,
} from '@/lib/crm/activityFields'
import type { CrmActivity, CrmTaskStatus } from '@/types/database'

type S = Pick<CrmTaskStatus, 'api_name' | 'sort_order' | 'is_default' | 'is_closed'>
const STATUSES: S[] = [
  { api_name: '完了', sort_order: 3, is_default: false, is_closed: true },
  { api_name: '未着手', sort_order: 1, is_default: true, is_closed: false },
  { api_name: '進行中', sort_order: 2, is_default: false, is_closed: false },
]

function row(id: string, date: string | null, over: Partial<TodoGroupRow> = {}): TodoGroupRow {
  return { id, activity_date: date, is_closed: false, created_at: '2026-12-01T00:00:00+09:00', ...over }
}

describe('状況の選び方', () => {
  it('並び順で返す。元の配列は変えない', () => {
    expect(sortedStatuses(STATUSES).map((s) => s.api_name)).toEqual(['未着手', '進行中', '完了'])
    expect(STATUSES[0].api_name).toBe('完了')
  })
  it('既定の状況は is_default。無ければ先頭の未完了', () => {
    expect(defaultTodoStatusOf(STATUSES)?.api_name).toBe('未着手')
    expect(defaultTodoStatusOf(STATUSES.map((s) => ({ ...s, is_default: false })))?.api_name).toBe('未着手')
    expect(defaultTodoStatusOf([])).toBeNull()
  })
  it('ワンクリックで完了にする状況は、先頭の is_closed', () => {
    expect(closedStatusOf(STATUSES)?.api_name).toBe('完了')
    expect(closedStatusOf(STATUSES.filter((s) => !s.is_closed))).toBeNull()
  })
})

describe('groupTodosByDue（期日で 4 つに分ける）', () => {
  const NOW = new Date('2026-12-04T03:00:00Z') // 日本の 2026-12-04 12:00

  it('期限切れ・今日・今後・期日なしに分け、期日の近い順に並べる', () => {
    const g = groupTodosByDue(
      [row('later2', '2026-12-20'), row('today', '2026-12-04'), row('over2', '2026-11-01'), row('none', null), row('over1', '2026-12-03'), row('later1', '2026-12-05')],
      NOW
    )
    expect(g.overdue.map((r) => r.id)).toEqual(['over2', 'over1'])
    expect(g.today.map((r) => r.id)).toEqual(['today'])
    expect(g.later.map((r) => r.id)).toEqual(['later1', 'later2'])
    expect(g.none.map((r) => r.id)).toEqual(['none'])
  })

  it('完了済みは、数に入れない（別に渡す）', () => {
    const g = groupTodosByDue([row('a', '2026-12-01', { is_closed: true }), row('b', '2026-12-01')], NOW)
    expect(g.overdue.map((r) => r.id)).toEqual(['b'])
    expect(g.done.map((r) => r.id)).toEqual(['a'])
  })

  it('日本の日付の境目: UTC の 14:59 は今日・15:00 は期限切れ', () => {
    const r = [row('x', '2026-12-04')]
    expect(groupTodosByDue(r, new Date('2026-12-04T14:59:59Z')).today).toHaveLength(1)
    expect(groupTodosByDue(r, new Date('2026-12-04T15:00:00Z')).overdue).toHaveLength(1)
  })

  it('期日なしは作った新しい順', () => {
    const g = groupTodosByDue(
      [row('old', null, { created_at: '2026-11-01T00:00:00+09:00' }), row('new', null, { created_at: '2026-12-01T00:00:00+09:00' })],
      NOW
    )
    expect(g.none.map((r) => r.id)).toEqual(['new', 'old'])
  })

  it('見出しの並びは Portal と同じ考え方（期限切れが先頭）', () => {
    expect(TODO_GROUPS.map((x) => x.id)).toEqual(['overdue', 'today', 'later', 'none'])
    expect(TODO_GROUPS.map((x) => x.label)).toEqual(['期限切れ', '今日', '今後', '期日なし'])
  })
})

describe('その他', () => {
  it('期日の表示は MM/DD。空は空', () => {
    expect(formatDueMonthDay('2026-12-04')).toBe('12/04')
    expect(formatDueMonthDay(null)).toBe('')
  })
  it('優先度は 高・中・低', () => {
    expect(ACTIVITY_PRIORITIES).toEqual(['高', '中', '低'])
  })
  it('未完了の ToDo を並べる: 期日の近い順・期日なしは後ろ', () => {
    const sorted = sortOpenTodos([row('c', null), row('b', '2026-12-09'), row('a', '2026-12-01')])
    expect(sorted.map((r) => r.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('sortDoneActivities（完了した活動の並び）', () => {
  type D = { id: string; activity_date: string | null; completed_at: string | null; created_at: string }
  const d = (id: string, over: Partial<D> = {}): D => ({
    id,
    activity_date: null,
    completed_at: null,
    created_at: '2026-12-01T00:00:00+09:00',
    ...over,
  })

  it('活動日の新しい順。取り込んだ過去の活動が、取り込んだ時刻で先頭に来ない', () => {
    const sorted = sortDoneActivities([
      d('imported-old', { activity_date: '2025-03-01', created_at: '2026-12-06T10:00:00+09:00' }),
      d('recent', { activity_date: '2026-11-20', created_at: '2026-11-20T09:00:00+09:00' }),
      d('mid', { activity_date: '2026-05-10', created_at: '2026-12-06T10:00:00+09:00' }),
    ])
    expect(sorted.map((r) => r.id)).toEqual(['recent', 'mid', 'imported-old'])
  })

  it('活動日が無ければ完了日時の日本の日付、それも無ければ作った日時の日本の日付で並べる', () => {
    const sorted = sortDoneActivities([
      d('created-only', { created_at: '2026-10-01T00:00:00+09:00' }),
      // UTC では 11/29 の 16:00。日本では 11/30 の 01:00
      d('completed', { completed_at: '2026-11-29T16:00:00Z', created_at: '2026-01-01T00:00:00+09:00' }),
      d('dated', { activity_date: '2026-11-15', created_at: '2026-01-01T00:00:00+09:00' }),
    ])
    expect(sorted.map((r) => r.id)).toEqual(['completed', 'dated', 'created-only'])
  })

  it('日本の日付の境目: UTC の 15:00 は日本では翌日', () => {
    const sorted = sortDoneActivities([
      d('a', { completed_at: '2026-12-01T14:59:00Z' }), // 日本の 12/01
      d('b', { completed_at: '2026-12-01T15:00:00Z' }), // 日本の 12/02
    ])
    expect(sorted.map((r) => r.id)).toEqual(['b', 'a'])
  })

  it('同じ日は作った新しい順', () => {
    const sorted = sortDoneActivities([
      d('old', { activity_date: '2026-11-20', created_at: '2026-11-01T00:00:00+09:00' }),
      d('new', { activity_date: '2026-11-20', created_at: '2026-11-19T00:00:00+09:00' }),
    ])
    expect(sorted.map((r) => r.id)).toEqual(['new', 'old'])
  })

  it('元の配列は変えない', () => {
    const rows = [d('a', { activity_date: '2026-01-01' }), d('b', { activity_date: '2026-02-01' })]
    sortDoneActivities(rows)
    expect(rows.map((r) => r.id)).toEqual(['a', 'b'])
  })

  it('groupTodosByDue の完了済み（done）も同じ並び', () => {
    const g = groupTodosByDue(
      [
        { id: 'old', activity_date: '2025-03-01', is_closed: true, completed_at: null, created_at: '2026-12-06T10:00:00+09:00' },
        { id: 'new', activity_date: '2026-11-20', is_closed: true, completed_at: null, created_at: '2026-11-20T10:00:00+09:00' },
      ],
      new Date('2026-12-06T03:00:00Z')
    )
    expect(g.done.map((r) => r.id)).toEqual(['new', 'old'])
  })
})

describe('withDerivedActivity（状況を変えたときの手元の行）', () => {
  const base = { status: '未着手', is_closed: false, completed_at: null, sobject: 'Task' } as CrmActivity
  it('完了にすると is_closed と completed_at を入れる', () => {
    const next = withDerivedActivity(base, { status: '完了' }, STATUSES, '2026-12-04T12:00:00.000+09:00')
    expect(next.is_closed).toBe(true)
    expect(next.completed_at).toBe('2026-12-04T12:00:00.000+09:00')
  })
  it('完了から戻すと completed_at を空にする', () => {
    const done = { ...base, status: '完了', is_closed: true, completed_at: '2026-12-01T00:00:00+09:00' } as CrmActivity
    const next = withDerivedActivity(done, { status: '進行中' }, STATUSES, 'x')
    expect(next.is_closed).toBe(false)
    expect(next.completed_at).toBeNull()
  })
  it('完了のまま別の完了へ変えても、完了した時刻は残す', () => {
    const done = { ...base, status: '完了', is_closed: true, completed_at: '2026-12-01T00:00:00+09:00' } as CrmActivity
    const next = withDerivedActivity(done, { status: '完了', subject: 'x' }, STATUSES, 'new')
    expect(next.completed_at).toBe('2026-12-01T00:00:00+09:00')
  })
  it('状況を変えないときは、派生の列を触らない', () => {
    const next = withDerivedActivity(base, { subject: '名前だけ' }, STATUSES, 'x')
    expect(next.is_closed).toBe(false)
    expect(next.completed_at).toBeNull()
  })
})

describe('activityAccountId（DB の crm_activity_account と同じ順）', () => {
  const opportunities = [
    { id: 'o-with', account_id: 'acc-opp' },
    { id: 'o-none', account_id: null },
  ]
  const contacts = [{ id: 'c1', account_id: 'acc-con' }]
  const row = (over: Partial<Pick<CrmActivity, 'what_account_id' | 'what_opportunity_id' | 'who_contact_id'>>) => ({
    what_account_id: null,
    what_opportunity_id: null,
    who_contact_id: null,
    ...over,
  })

  it('取引先が付いていれば、それを使う', () => {
    expect(activityAccountId(row({ what_account_id: 'acc-1', what_opportunity_id: 'o-with', who_contact_id: 'c1' }), opportunities, contacts)).toBe('acc-1')
  })
  it('商談が付いていれば、商談の取引先を使う（責任者の取引先より先）', () => {
    expect(activityAccountId(row({ what_opportunity_id: 'o-with', who_contact_id: 'c1' }), opportunities, contacts)).toBe('acc-opp')
  })
  it('取引先を外した商談の ToDo は、責任者がいても空のまま（責任者の取引先へ戻さない）', () => {
    expect(activityAccountId(row({ what_opportunity_id: 'o-none', who_contact_id: 'c1' }), opportunities, contacts)).toBeNull()
  })
  it('商談がまだ手元に無いときも、責任者の取引先へ戻さない', () => {
    expect(activityAccountId(row({ what_opportunity_id: 'o-unknown', who_contact_id: 'c1' }), opportunities, contacts)).toBeNull()
  })
  it('商談も取引先も無いときだけ、責任者の取引先を使う', () => {
    expect(activityAccountId(row({ who_contact_id: 'c1' }), opportunities, contacts)).toBe('acc-con')
    expect(activityAccountId(row({}), opportunities, contacts)).toBeNull()
  })
})

describe('splitActivityTimeline（今後の予定と期限切れ / 過去の活動）', () => {
  // 日本の 2026-12-08 12:00
  const NOW = new Date('2026-12-08T03:00:00Z')
  type R = Parameters<typeof splitActivityTimeline>[0][number] & { id: string }
  const t = (id: string, over: Partial<R> = {}): R => ({
    id,
    sobject: 'Task',
    is_closed: false,
    activity_date: '2026-12-10',
    start_at: null,
    completed_at: null,
    created_at: '2026-12-01T00:00:00+09:00',
    ...over,
  })
  const e = (id: string, start: string, over: Partial<R> = {}): R => t(id, { sobject: 'Event', activity_date: null, start_at: start, ...over })
  const ids = (rows: readonly { id: string }[]) => rows.map((r) => r.id)

  it('未完了の ToDo と開始が今以降の行動を、日付の昇順で「今後の予定と期限切れ」に並べる', () => {
    const { upcoming, past } = splitActivityTimeline(
      [t('later', { activity_date: '2026-12-20' }), e('ev', '2026-12-09T14:00:00+09:00'), t('over', { activity_date: '2026-12-01' }), t('soon', { activity_date: '2026-12-08' })],
      NOW
    )
    expect(ids(upcoming)).toEqual(['over', 'soon', 'ev', 'later'])
    expect(past).toEqual([])
  })

  it('期日なしの ToDo は予定の最後（同じ並びの中では作った新しい順）', () => {
    const { upcoming } = splitActivityTimeline(
      [t('n-old', { activity_date: null, created_at: '2026-12-01T00:00:00+09:00' }), t('n-new', { activity_date: null, created_at: '2026-12-05T00:00:00+09:00' }), e('ev', '2026-12-30T10:00:00+09:00')],
      NOW
    )
    expect(ids(upcoming)).toEqual(['ev', 'n-new', 'n-old'])
  })

  it('同じ日なら、時刻のない ToDo が行動より先。行動は開始の早い順', () => {
    const { upcoming } = splitActivityTimeline(
      [e('ev-late', '2026-12-10T15:00:00+09:00'), e('ev-early', '2026-12-10T09:00:00+09:00'), t('todo', { activity_date: '2026-12-10' })],
      NOW
    )
    expect(ids(upcoming)).toEqual(['todo', 'ev-early', 'ev-late'])
  })

  it('開始が今より前の行動と、完了した ToDo は「過去の活動」。新しい順', () => {
    const { upcoming, past } = splitActivityTimeline(
      [
        t('done-old', { is_closed: true, activity_date: '2026-11-01' }),
        e('ev-past', '2026-12-08T10:00:00+09:00'),
        t('done-new', { is_closed: true, activity_date: '2026-12-05' }),
        e('ev-older', '2026-11-20T10:00:00+09:00'),
      ],
      NOW
    )
    expect(upcoming).toEqual([])
    expect(ids(past)).toEqual(['ev-past', 'done-new', 'ev-older', 'done-old'])
  })

  it('完了した ToDo は、期日がなければ完了した日（日本時間）で並べる', () => {
    const { past } = splitActivityTimeline(
      [
        t('a', { is_closed: true, activity_date: null, completed_at: '2026-12-02T00:00:00Z' }), // 日本の 12/02
        t('b', { is_closed: true, activity_date: null, completed_at: '2026-12-03T00:00:00Z' }), // 日本の 12/03
      ],
      NOW
    )
    expect(ids(past)).toEqual(['b', 'a'])
  })

  it('開始がちょうど今の行動は「今後」。1 ミリ秒前は「過去」', () => {
    const now = new Date('2026-12-08T05:00:00.000Z')
    expect(ids(splitActivityTimeline([e('x', '2026-12-08T05:00:00.000Z')], now).upcoming)).toEqual(['x'])
    expect(ids(splitActivityTimeline([e('x', '2026-12-08T04:59:59.999Z')], now).past)).toEqual(['x'])
  })

  it('日本の日付の境目: UTC では前日でも、日本の日付で同じ日に並べる', () => {
    // 日本の 12/10 00:30 = UTC の 12/09 15:30。ToDo（12/10）と同じ日になり、時刻のない ToDo が先
    const { upcoming } = splitActivityTimeline([e('ev', '2026-12-09T15:30:00Z'), t('todo', { activity_date: '2026-12-10' }), t('prev', { activity_date: '2026-12-09' })], NOW)
    expect(ids(upcoming)).toEqual(['prev', 'todo', 'ev'])
  })

  it('開始が読めない行動は、過去の活動の最後', () => {
    const { past } = splitActivityTimeline([e('bad', 'xx', { created_at: '2026-12-02T00:00:00+09:00' }), e('ok', '2026-12-01T10:00:00+09:00')], NOW)
    expect(ids(past)).toEqual(['ok', 'bad'])
  })

  it('元の配列は変えない', () => {
    const rows = [t('b', { activity_date: '2026-12-20' }), t('a', { activity_date: '2026-12-09' })]
    splitActivityTimeline(rows, NOW)
    expect(ids(rows)).toEqual(['b', 'a'])
  })
})

describe('行動の日時の表示と入力', () => {
  it('formatEventStart: 「12/8 14:00」（日本時間・月日は 0 埋めしない）', () => {
    expect(formatEventStart('2026-12-08T14:00:00+09:00', false)).toBe('12/8 14:00')
    expect(formatEventStart('2026-12-08T05:05:00Z', false)).toBe('12/8 14:05')
  })
  it('formatEventStart: UTC の前日 15 時は日本の翌日 0 時', () => {
    expect(formatEventStart('2026-12-07T15:00:00Z', false)).toBe('12/8 00:00')
  })
  it('formatEventStart: 終日は日付だけ。読めない・空は空', () => {
    expect(formatEventStart('2026-12-08T00:00:00+09:00', true)).toBe('12/8')
    expect(formatEventStart(null, false)).toBe('')
    expect(formatEventStart('xx', false)).toBe('')
  })

  it('toJstInputValue: datetime-local は分まで、終日は日付だけ（日本時間）', () => {
    expect(toJstInputValue('2026-12-08T05:30:00Z', false)).toBe('2026-12-08T14:30')
    expect(toJstInputValue('2026-12-08T05:30:00Z', true)).toBe('2026-12-08')
    expect(toJstInputValue(null, false)).toBe('')
    expect(toJstInputValue('xx', false)).toBe('')
  })

  it('fromJstInputValue: 日本時間の時差つきにする。日付だけなら 0:00。読めなければ null', () => {
    expect(fromJstInputValue('2026-12-08T14:30')).toBe('2026-12-08T14:30:00+09:00')
    expect(fromJstInputValue('2026-12-08')).toBe('2026-12-08T00:00:00+09:00')
    expect(fromJstInputValue('')).toBeNull()
    expect(fromJstInputValue('2026-13-45')).toBeNull()
  })

  it('shiftEnd: 開始を動かした幅だけ、終了もずらす', () => {
    expect(shiftEnd('2026-12-08T14:00:00+09:00', '2026-12-08T15:30:00+09:00', '2026-12-08T15:00:00+09:00')).toBe('2026-12-08T16:30:00+09:00')
    // 日をまたぐ
    expect(shiftEnd('2026-12-08T23:00:00+09:00', '2026-12-09T09:00:00+09:00', '2026-12-09T00:00:00+09:00')).toBe('2026-12-09T10:00:00+09:00')
    // 前へ動かす
    expect(shiftEnd('2026-12-08T14:00:00+09:00', '2026-12-08T13:00:00+09:00', '2026-12-08T15:00:00+09:00')).toBe('2026-12-08T14:00:00+09:00')
  })
  it('shiftEnd: 読めない値のときは終了をそのまま返す', () => {
    expect(shiftEnd('xx', '2026-12-08T13:00:00+09:00', '2026-12-08T15:00:00+09:00')).toBe('2026-12-08T15:00:00+09:00')
  })
})

describe('plusHours', () => {
  it('日本時間の時差つきで、時間を足す（日をまたぐ）', () => {
    expect(plusHours('2026-12-08T23:30:00+09:00', 1)).toBe('2026-12-09T00:30:00+09:00')
    expect(plusHours('2026-12-08T00:00:00Z', 1)).toBe('2026-12-08T10:00:00+09:00')
  })
  it('読めない値はそのまま', () => {
    expect(plusHours('xx', 1)).toBe('xx')
  })
})

describe('defaultEventRange（新しい行動の既定の時間）', () => {
  it('開始は次の正時、終了は開始の 1 時間後（端末の時刻）', () => {
    const { start_at, end_at } = defaultEventRange(new Date(2026, 11, 8, 13, 30, 15, 200))
    expect(new Date(start_at).getTime()).toBe(new Date(2026, 11, 8, 14, 0, 0, 0).getTime())
    expect(new Date(end_at).getTime()).toBe(new Date(2026, 11, 8, 15, 0, 0, 0).getTime())
  })
  it('ちょうど正時のときは、次の時間の頭', () => {
    const { start_at } = defaultEventRange(new Date(2026, 11, 8, 14, 0, 0, 0))
    expect(new Date(start_at).getTime()).toBe(new Date(2026, 11, 8, 15, 0, 0, 0).getTime())
  })
  it('日をまたぐ（23:30 → 翌日 0:00〜1:00）', () => {
    const { start_at, end_at } = defaultEventRange(new Date(2026, 11, 31, 23, 30))
    expect(new Date(start_at).getTime()).toBe(new Date(2027, 0, 1, 0, 0).getTime())
    expect(new Date(end_at).getTime()).toBe(new Date(2027, 0, 1, 1, 0).getTime())
  })
  it('UTC に変換せず、端末の時刻に時差を付けた文字列で返す', () => {
    const { start_at } = defaultEventRange(new Date(2026, 11, 8, 13, 30))
    expect(start_at.startsWith('2026-12-08T14:00:00')).toBe(true)
    expect(start_at).toMatch(/[+-]\d{2}:\d{2}$/)
  })
})
