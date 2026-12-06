import { describe, expect, it } from 'vitest'
import {
  FOLLOW_UP_ISSUE_LABEL,
  countFollowUps,
  detectFollowUpIssues,
  followUpIssuesByOpportunity,
  isLeadUntouched,
  LEAD_UNTOUCHED_LABEL,
  UNTOUCHED_LEAD_DAYS,
  nextOpenTodo,
  todayJstYmd,
  type FollowUpTask,
} from '@/lib/crm/followUp'

const TODAY = '2026-12-04'

function todo(over: Partial<FollowUpTask> = {}): FollowUpTask {
  return {
    sobject: 'Task',
    what_opportunity_id: 'o1',
    is_closed: false,
    activity_date: '2026-12-10',
    subject: '見積を送る',
    ...over,
  }
}

describe('todayJstYmd（日本の今日）', () => {
  it('UTC の 14:59 はまだ日本の同じ日', () => {
    expect(todayJstYmd(new Date('2026-12-03T14:59:59Z'))).toBe('2026-12-03')
  })
  it('UTC の 15:00 から日本の翌日になる（日付の境目）', () => {
    expect(todayJstYmd(new Date('2026-12-03T15:00:00Z'))).toBe('2026-12-04')
  })
  it('月またぎ・年またぎでもずれない', () => {
    expect(todayJstYmd(new Date('2026-12-31T15:00:00Z'))).toBe('2027-01-01')
  })
})

describe('detectFollowUpIssues（商談の抜け漏れ）', () => {
  const base = { isClosed: false, isPostWin: false, closeDate: '2026-12-31' }

  it('完了した商談（受注・失注）は判定しない', () => {
    expect(detectFollowUpIssues({ ...base, isClosed: true, closeDate: '2020-01-01', tasks: [] }, TODAY)).toEqual([])
  })

  it('未完了の ToDo が無ければ「次の ToDo が未設定」', () => {
    expect(detectFollowUpIssues({ ...base, tasks: [] }, TODAY)).toEqual(['no_next_task'])
    // 完了済みの ToDo しかないときも未設定
    expect(detectFollowUpIssues({ ...base, tasks: [todo({ is_closed: true })] }, TODAY)).toEqual(['no_next_task'])
  })

  it('期日が今日より前の未完了 ToDo があれば「期限切れ」。今日の期日はまだ切れていない', () => {
    expect(detectFollowUpIssues({ ...base, tasks: [todo({ activity_date: '2026-12-03' })] }, TODAY)).toEqual(['overdue_task'])
    expect(detectFollowUpIssues({ ...base, tasks: [todo({ activity_date: TODAY })] }, TODAY)).toEqual([])
  })

  it('期日なしの ToDo は期限切れにならない。ToDo としては数える', () => {
    expect(detectFollowUpIssues({ ...base, tasks: [todo({ activity_date: null })] }, TODAY)).toEqual([])
  })

  it('完了済みの期限切れは数えない', () => {
    expect(
      detectFollowUpIssues({ ...base, tasks: [todo({ activity_date: '2026-11-01', is_closed: true }), todo()] }, TODAY)
    ).toEqual([])
  })

  it('完了予定日が今日より前なら「完了予定日を過ぎている」。今日はまだ過ぎていない', () => {
    expect(detectFollowUpIssues({ ...base, closeDate: '2026-12-03', tasks: [todo()] }, TODAY)).toEqual(['close_date_passed'])
    expect(detectFollowUpIssues({ ...base, closeDate: TODAY, tasks: [todo()] }, TODAY)).toEqual([])
  })

  it('複数あれば、期限切れ → 次の ToDo → 完了予定日の順に返す', () => {
    expect(
      detectFollowUpIssues({ ...base, closeDate: '2026-01-01', tasks: [todo({ activity_date: '2026-11-30' })] }, TODAY)
    ).toEqual(['overdue_task', 'close_date_passed'])
    expect(detectFollowUpIssues({ ...base, closeDate: '2026-01-01', tasks: [] }, TODAY)).toEqual([
      'no_next_task',
      'close_date_passed',
    ])
  })

  it('Event は ToDo として数えない', () => {
    expect(detectFollowUpIssues({ ...base, tasks: [todo({ sobject: 'Event' })] }, TODAY)).toEqual(['no_next_task'])
  })

  describe('受注後の手続き中', () => {
    const post = { isClosed: false, isPostWin: true, closeDate: '2020-01-01' }
    it('ToDo が無くても完了予定日を過ぎていても、注意は出さない', () => {
      expect(detectFollowUpIssues({ ...post, tasks: [] }, TODAY)).toEqual([])
    })
    it('期限切れの ToDo だけは出す', () => {
      expect(detectFollowUpIssues({ ...post, tasks: [todo({ activity_date: '2026-12-01' })] }, TODAY)).toEqual(['overdue_task'])
    })
  })
})

describe('followUpIssuesByOpportunity（商談ごとにまとめる）', () => {
  const stages = [
    { api_name: '見積提出', is_post_win: false },
    { api_name: '社内手続き', is_post_win: true },
  ]
  const opps = [
    { id: 'o1', stage_name: '見積提出', is_closed: false, close_date: '2026-12-31' },
    { id: 'o2', stage_name: '社内手続き', is_closed: false, close_date: '2020-01-01' },
    { id: 'o3', stage_name: '見積提出', is_closed: true, close_date: '2020-01-01' },
    { id: 'o4', stage_name: '見積提出', is_closed: false, close_date: '2026-12-31' },
  ]
  const now = new Date('2026-12-04T03:00:00Z')

  it('商談ごとに自分の ToDo だけで判定する（受注後・完了済みは仕様どおり）', () => {
    const map = followUpIssuesByOpportunity(
      opps,
      [
        todo({ what_opportunity_id: 'o1', activity_date: '2026-12-01' }),
        todo({ what_opportunity_id: 'o4', activity_date: '2026-12-20' }),
        todo({ what_opportunity_id: 'oX', activity_date: '2026-01-01' }),
      ],
      stages,
      now
    )
    expect(map.get('o1')).toEqual(['overdue_task'])
    expect(map.get('o2')).toEqual([])
    expect(map.get('o3')).toEqual([])
    expect(map.get('o4')).toEqual([])
  })

  it('日本時間の日付の境目で判定が変わる（UTC の 14:59 → 15:00）', () => {
    const t = [todo({ what_opportunity_id: 'o1', activity_date: '2026-12-04' })]
    const before = followUpIssuesByOpportunity(opps, t, stages, new Date('2026-12-04T14:59:59Z'))
    const after = followUpIssuesByOpportunity(opps, t, stages, new Date('2026-12-04T15:00:00Z'))
    expect(before.get('o1')).toEqual([])
    expect(after.get('o1')).toEqual(['overdue_task'])
  })

  it('フェーズが見つからない商談は、受注後ではない扱い', () => {
    const map = followUpIssuesByOpportunity([{ ...opps[1], stage_name: '消えたフェーズ' }], [], stages, now)
    expect(map.get('o2')).toEqual(['no_next_task', 'close_date_passed'])
  })
})

describe('countFollowUps と nextOpenTodo', () => {
  it('種類ごとの件数を数える', () => {
    const map = new Map([
      ['a', ['overdue_task', 'no_next_task'] as const],
      ['b', ['no_next_task'] as const],
      ['c', [] as const],
    ])
    expect(countFollowUps(map as never)).toEqual({ overdue_task: 1, no_next_task: 2, close_date_passed: 0 })
  })

  it('次の ToDo は、未完了のうち期日がいちばん近いもの（期日なしは後ろ）', () => {
    const a = todo({ subject: 'a', activity_date: '2026-12-20' })
    const b = todo({ subject: 'b', activity_date: '2026-12-08' })
    const c = todo({ subject: 'c', activity_date: null })
    const d = todo({ subject: 'd', activity_date: '2026-12-01', is_closed: true })
    expect(nextOpenTodo([a, c, b, d])?.subject).toBe('b')
    expect(nextOpenTodo([c, a])?.subject).toBe('a')
    expect(nextOpenTodo([d])).toBeNull()
    expect(nextOpenTodo([])).toBeNull()
  })

  it('ラベルは Portal と同じ文言', () => {
    expect(FOLLOW_UP_ISSUE_LABEL).toEqual({
      overdue_task: '期限切れのToDoあり',
      no_next_task: '次のToDoが未設定',
      close_date_passed: '完了予定日を過ぎています',
    })
  })
})

describe('isLeadUntouched（リードの未着手 3 日超）', () => {
  // 日本時間の 2026-12-05 12:00
  const NOW = new Date('2026-12-05T03:00:00Z')
  const lead = (over: Partial<{ status: string; is_converted: boolean; created_at: string }> = {}) => ({
    status: '未対応',
    is_converted: false,
    created_at: '2026-12-01T01:00:00Z',
    ...over,
  })

  it('文言と日数は Portal と同じ（3 日）', () => {
    expect(UNTOUCHED_LEAD_DAYS).toBe(3)
    expect(LEAD_UNTOUCHED_LABEL).toBe('未着手3日')
  })

  it('状況が既定のまま、作成から 3 日以上たったら true（日本の日付で数える）', () => {
    expect(isLeadUntouched(lead(), '未対応', NOW)).toBe(true) // 12/01 → 12/05 = 4 日
  })

  it('ちょうど 3 日で true（Portal と同じく 3 日目から印を出す）', () => {
    expect(isLeadUntouched(lead({ created_at: '2026-12-02T01:00:00Z' }), '未対応', NOW)).toBe(true)
  })

  it('2 日はまだ false', () => {
    expect(isLeadUntouched(lead({ created_at: '2026-12-03T01:00:00Z' }), '未対応', NOW)).toBe(false)
  })

  it('日付の境目は日本時間で見る（UTC の 14:59 はまだ同じ日）', () => {
    // JST 12/02 23:59 作成 → 12/05 まで 3 日
    expect(isLeadUntouched(lead({ created_at: '2026-12-02T14:59:59Z' }), '未対応', NOW)).toBe(true)
    // JST 12/03 00:00 作成 → 12/05 まで 2 日
    expect(isLeadUntouched(lead({ created_at: '2026-12-02T15:00:00Z' }), '未対応', NOW)).toBe(false)
  })

  it('状況を変えたリードは対象外', () => {
    expect(isLeadUntouched(lead({ status: '対応中' }), '未対応', NOW)).toBe(false)
  })

  it('取引開始済みは対象外', () => {
    expect(isLeadUntouched(lead({ is_converted: true }), '未対応', NOW)).toBe(false)
  })

  it('既定の状況が分からないときは判定しない', () => {
    expect(isLeadUntouched(lead(), null, NOW)).toBe(false)
  })

  it('読めない作成日は判定しない', () => {
    expect(isLeadUntouched(lead({ created_at: '' }), '未対応', NOW)).toBe(false)
  })
})

describe('行動（Event）は抜け漏れの判定に入らない', () => {
  const base = { isClosed: false, isPostWin: false, closeDate: '2026-12-31' }
  // 行動に期日（activity_date）は無いが、念のため古い日付が入っていても期限切れに数えない
  const event = (over: Partial<FollowUpTask> = {}) => todo({ sobject: 'Event', activity_date: '2026-11-01', subject: '打ち合わせ', ...over })

  it('期限切れの ToDo に数えない', () => {
    expect(detectFollowUpIssues({ ...base, tasks: [event(), todo({ activity_date: '2026-12-20' })] }, TODAY)).toEqual([])
  })

  it('行動しかない商談は「次の ToDo が未設定」のまま（行動は次の ToDo ではない）', () => {
    expect(detectFollowUpIssues({ ...base, tasks: [event({ activity_date: null })] }, TODAY)).toEqual(['no_next_task'])
  })

  it('商談ごとにまとめるときも、行動は期限切れにしない', () => {
    const result = followUpIssuesByOpportunity(
      [{ id: 'o1', stage_name: '見積提出', is_closed: false, close_date: '2026-12-31' }],
      [event(), todo({ activity_date: '2026-12-20' })],
      [],
      new Date('2026-12-04T03:00:00Z')
    )
    expect(result.get('o1')).toEqual([])
  })

  it('いちばん近い未完了の ToDo に、行動を選ばない', () => {
    const t = todo({ activity_date: '2026-12-20', subject: 'ToDo' })
    expect(nextOpenTodo([event(), t])).toBe(t)
  })
})
