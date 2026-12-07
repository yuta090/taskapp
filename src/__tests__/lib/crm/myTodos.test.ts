import { describe, it, expect } from 'vitest'
import {
  MY_CRM_TODOS_MAX_ROWS,
  buildMyCrmTodoGroups,
  crmTodoHref,
  fetchMyOpenCrmTodos,
  shouldShowCrmTodos,
  type MyCrmTodo,
} from '@/lib/crm/myTodos'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { DEFAULT_MY_TASK_VIEW } from '@/lib/tasks/myTaskViews'

/**
 * PR16: マイタスクに、自分が担当の未完了の営業の ToDo を出す（tasks には入れず、表示側で並べる）。
 * 出るのは自分にチェックのある space の分だけ（DB の RLS に加えて、画面でもチェックの一覧で絞る）。
 */

const row = (over: Partial<MyCrmTodo>): MyCrmTodo => ({
  id: 'a1',
  space_id: 's1',
  subject: '電話する',
  activity_date: null,
  is_closed: false,
  created_at: '2026-12-01T00:00:00+09:00',
  priority: null,
  ...over,
})

// 2026-12-07 10:00（日本時間）
const NOW = new Date('2026-12-07T01:00:00Z')

describe('buildMyCrmTodoGroups', () => {
  it('期限切れ・今日・今後・期日なしに分け、空のまとまりは出さない', () => {
    const groups = buildMyCrmTodoGroups(
      [
        row({ id: 'none', activity_date: null }),
        row({ id: 'late', activity_date: '2026-12-06' }),
        row({ id: 'today', activity_date: '2026-12-07' }),
      ],
      { spaceIds: ['s1'], spaceFilter: null, now: NOW }
    )
    expect(groups.map((g) => [g.id, g.label, g.rows.map((r) => r.id)])).toEqual([
      ['overdue', '期限切れ', ['late']],
      ['today', '今日', ['today']],
      ['none', '期日なし', ['none']],
    ])
  })

  it('チェックの無い space の行は出さない（チェックを外した直後の古いキャッシュでも）', () => {
    const groups = buildMyCrmTodoGroups([row({ id: 'x', space_id: 's2' }), row({ id: 'y', space_id: 's1' })], {
      spaceIds: ['s1'],
      spaceFilter: null,
      now: NOW,
    })
    expect(groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual(['y'])
  })

  it('プロジェクトで絞っているときは、その space の行だけ', () => {
    const groups = buildMyCrmTodoGroups([row({ id: 'x', space_id: 's2' }), row({ id: 'y', space_id: 's1' })], {
      spaceIds: ['s1', 's2'],
      spaceFilter: 's2',
      now: NOW,
    })
    expect(groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual(['x'])
  })

  it('完了した行は出さない', () => {
    expect(buildMyCrmTodoGroups([row({ is_closed: true })], { spaceIds: ['s1'], spaceFilter: null, now: NOW })).toEqual([])
  })
})

describe('shouldShowCrmTodos', () => {
  it('既定（アクティブ）とすべてで出す', () => {
    expect(shouldShowCrmTodos(DEFAULT_MY_TASK_VIEW)).toBe(true)
    expect(shouldShowCrmTodos({ ...DEFAULT_MY_TASK_VIEW, tab: 'all' })).toBe(true)
  })

  it('未着手・完了のタブ、ボールの絞り込み、未読コメントでは出さない（ToDo はそれを持たない）', () => {
    expect(shouldShowCrmTodos({ ...DEFAULT_MY_TASK_VIEW, tab: 'backlog' })).toBe(false)
    expect(shouldShowCrmTodos({ ...DEFAULT_MY_TASK_VIEW, tab: 'done' })).toBe(false)
    expect(shouldShowCrmTodos({ ...DEFAULT_MY_TASK_VIEW, ball: 'external' })).toBe(false)
    expect(shouldShowCrmTodos({ ...DEFAULT_MY_TASK_VIEW, unreadOnly: true })).toBe(false)
  })
})

describe('crmTodoHref', () => {
  it('営業の ToDo の画面で、その ToDo を開く', () => {
    expect(crmTodoHref('o1', 's1', 'a1')).toBe('/o1/project/s1/crm/todos?todo=a1')
  })
})

describe('crmQueryKeys.myOpenTodos', () => {
  it('組織と本人ごとのキーで、space ごとの活動のキーと重ならない', () => {
    const key = crmQueryKeys.myOpenTodos('o1', 'u1', ['s1'])
    expect(key.slice(0, 5)).toEqual(['crm', 'activities', 'mine', 'o1', 'u1'])
    expect(key).not.toEqual(crmQueryKeys.activities('mine'))
  })

  it('チェックのある space が増えたら別のキーになる（増えた space の ToDo を読み直す）', () => {
    expect(crmQueryKeys.myOpenTodos('o1', 'u1', ['s1'])).not.toEqual(crmQueryKeys.myOpenTodos('o1', 'u1', ['s1', 's2']))
  })

  it('myOpenTodosAll は全員・全組織の myOpenTodos の前方一致の先頭（ToDo を書いたあとにまとめて古くする）', () => {
    const all = crmQueryKeys.myOpenTodosAll
    expect(crmQueryKeys.myOpenTodos('o1', 'u1', ['s1']).slice(0, all.length)).toEqual([...all])
  })
})

/** 呼ばれた絞り込みを記録する、偽の supabase のクエリ */
function fakeSupabase(pages: MyCrmTodo[][]) {
  const calls: Array<[string, ...unknown[]]> = []
  let page = 0
  const builder: Record<string, unknown> = {}
  for (const name of ['select', 'eq', 'in', 'order', 'abortSignal']) {
    builder[name] = (...args: unknown[]) => {
      calls.push([name, ...args])
      return builder
    }
  }
  builder.range = (from: number, to: number) => {
    calls.push(['range', from, to])
    const data = pages[page++] ?? []
    return Promise.resolve({ data, error: null })
  }
  const client = {
    from: (table: string) => {
      calls.push(['from', table])
      return builder
    },
  }
  return { client, calls }
}

describe('fetchMyOpenCrmTodos', () => {
  it('組織・自分の担当・未完了の ToDo・チェックのある space で絞って読む', async () => {
    const { client, calls } = fakeSupabase([[row({ id: 'a1' })]])
    const rows = await fetchMyOpenCrmTodos(client as never, { orgId: 'o1', userId: 'u1', spaceIds: ['s1', 's2'] })
    expect(rows.map((r) => r.id)).toEqual(['a1'])
    expect(calls).toContainEqual(['from', 'crm_activities'])
    expect(calls).toContainEqual(['eq', 'org_id', 'o1'])
    expect(calls).toContainEqual(['eq', 'owner_id', 'u1'])
    expect(calls).toContainEqual(['eq', 'sobject', 'Task'])
    expect(calls).toContainEqual(['eq', 'is_closed', false])
    expect(calls).toContainEqual(['in', 'space_id', ['s1', 's2']])
    // 本文・カスタム項目など重い列は読まない
    const select = calls.find((c) => c[0] === 'select')
    expect(String(select?.[1])).not.toContain('*')
  })

  it('画面を離れたら取得を止められるよう、渡された signal を通信に付ける', async () => {
    const { client, calls } = fakeSupabase([[row({ id: 'a1' })]])
    const controller = new AbortController()
    await fetchMyOpenCrmTodos(client as never, { orgId: 'o1', userId: 'u1', spaceIds: ['s1'], signal: controller.signal })
    expect(calls).toContainEqual(['abortSignal', controller.signal])
  })

  it('チェックのある space が 0 なら通信しない', async () => {
    const { client, calls } = fakeSupabase([])
    expect(await fetchMyOpenCrmTodos(client as never, { orgId: 'o1', userId: 'u1', spaceIds: [] })).toEqual([])
    expect(calls).toEqual([])
  })

  it('上限を超えては読まない', () => {
    expect(MY_CRM_TODOS_MAX_ROWS).toBeGreaterThanOrEqual(1000)
  })
})
