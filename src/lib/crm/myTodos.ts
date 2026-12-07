/**
 * マイタスクに出す、自分が担当の未完了の営業の ToDo（PR16）。
 *
 * tasks には入れず、マイタスクの画面が別の欄として並べる（tasks は相手先に見える境界が違うため。設計書 1-3）。
 * 出すのは自分にチェックのある space の分だけ。DB の RLS が絞るうえに、画面でもチェックの一覧で絞る
 * （チェックを外した直後、永続キャッシュに残った行を出さないため）。
 *
 * このファイルはスマホアプリからも共有されうる `src/lib` に置くので、React・ブラウザに依存しない。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { collectRemainingPages, TASKS_PAGE_SIZE } from '@/lib/supabase/queries'
import { TODO_GROUPS, groupTodosByDue, type TodoGroupId } from '@/lib/crm/activityFields'
import type { MyTaskViewState } from '@/lib/tasks/myTaskViews'

/** マイタスクの欄に要る列だけ（説明・カスタム項目などの重い列は読まない） */
export interface MyCrmTodo {
  id: string
  space_id: string
  subject: string
  /** 期日（YYYY-MM-DD） */
  activity_date: string | null
  is_closed: boolean
  created_at: string
  priority: string | null
}

const COLUMNS = 'id, space_id, subject, activity_date, is_closed, created_at, priority'

/** 読む上限。1 人が担当する未完了の ToDo はふつう数十件なので、ここに届くことはまず無い */
export const MY_CRM_TODOS_MAX_ROWS = 2000

/**
 * 自分が担当の未完了の ToDo を、チェックのある space の分だけ読む（部分索引 crm_activities_owner_idx を使う）。
 * チェックのある space が無ければ通信しない。
 */
export async function fetchMyOpenCrmTodos(
  supabase: SupabaseClient,
  {
    orgId,
    userId,
    spaceIds,
    signal,
  }: {
    orgId: string
    userId: string
    spaceIds: readonly string[]
    /** react-query の signal。画面を離れたら取得を止める（遅れて届いた古い行で、保存後の「古い」印を消さないため） */
    signal?: AbortSignal
  }
): Promise<MyCrmTodo[]> {
  if (spaceIds.length === 0) return []
  const fetchPage = (from: number, to: number) => {
    if (from >= MY_CRM_TODOS_MAX_ROWS) return Promise.resolve({ data: [] as MyCrmTodo[], error: null })
    const query = supabase
      .from('crm_activities')
      .select(COLUMNS)
      .eq('org_id', orgId)
      .eq('owner_id', userId)
      .eq('sobject', 'Task')
      .eq('is_closed', false)
      .in('space_id', [...spaceIds])
      .order('activity_date', { ascending: true, nullsFirst: false })
      .order('id', { ascending: true })
    return (signal ? query.abortSignal(signal) : query)
      .range(from, to)
      .then((res) => ({ data: (res.data ?? null) as MyCrmTodo[] | null, error: res.error }))
  }

  const first = await fetchPage(0, TASKS_PAGE_SIZE - 1)
  if (first.error) throw first.error
  const rows = await collectRemainingPages<MyCrmTodo>(first.data ?? [], fetchPage, TASKS_PAGE_SIZE)
  return rows.slice(0, MY_CRM_TODOS_MAX_ROWS)
}

export interface MyCrmTodoGroup {
  id: TodoGroupId
  label: string
  rows: MyCrmTodo[]
}

/**
 * 期日で 4 つ（期限切れ・今日・今後・期日なし）に分ける。空のまとまりは出さない。
 * spaceIds（自分のチェックのある space）に無い行と、完了した行は落とす。spaceFilter はマイタスクの「プロジェクト」の絞り込み。
 */
export function buildMyCrmTodoGroups(
  rows: readonly MyCrmTodo[],
  { spaceIds, spaceFilter, now = new Date() }: { spaceIds: readonly string[]; spaceFilter: string | null; now?: Date }
): MyCrmTodoGroup[] {
  const allowed = new Set(spaceIds)
  const shown = rows.filter((r) => allowed.has(r.space_id) && (spaceFilter == null || r.space_id === spaceFilter))
  const grouped = groupTodosByDue(shown, now)
  return TODO_GROUPS.map(({ id, label }) => ({ id, label, rows: grouped[id] })).filter((g) => g.rows.length > 0)
}

/**
 * マイタスクの表示の状態で、営業の ToDo の欄を出すか。
 * ToDo は未完了だけを読み、ボールも未読コメントも持たないので、それで絞っているときは出さない。
 */
export function shouldShowCrmTodos(view: Pick<MyTaskViewState, 'tab' | 'ball' | 'unreadOnly'>): boolean {
  return (view.tab === 'active' || view.tab === 'all') && view.ball === 'all' && !view.unreadOnly
}

/** 営業の ToDo の画面で、その ToDo を開く URL */
export function crmTodoHref(orgId: string, spaceId: string, activityId: string): string {
  return `/${orgId}/project/${spaceId}/crm/todos?todo=${encodeURIComponent(activityId)}`
}
