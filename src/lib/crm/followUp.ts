/**
 * 商談の抜け漏れ（フォローアップ）の判定。手元に読み込んだ ToDo と商談に対する純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 文言と並びは Portal の商談の一覧（FollowUpBadges・件数のタイル）に合わせる。
 * 判定にフェーズの名前は使わない。フェーズの属性（完了・受注後の手続き中）は引数で受け取る。
 * 「今日」は日本時間（jstNow を挟む）。実行環境が UTC（本番・CI）でも日付がずれない。
 */
import { formatDateToLocalString } from '@/lib/gantt/dateUtils'
import { jstNow } from '@/lib/datetime/jstNow'

export type FollowUpIssue = 'overdue_task' | 'no_next_task' | 'close_date_passed'

/** 注意の並び。バッジもタイルもこの順に出す（Portal と同じ） */
export const FOLLOW_UP_ISSUES: readonly FollowUpIssue[] = ['overdue_task', 'no_next_task', 'close_date_passed']

/** 行のバッジの文言 */
export const FOLLOW_UP_ISSUE_LABEL: Record<FollowUpIssue, string> = {
  overdue_task: '期限切れのToDoあり',
  no_next_task: '次のToDoが未設定',
  close_date_passed: '完了予定日を過ぎています',
}

/** 件数のタイルの文言 */
export const FOLLOW_UP_TILE_LABEL: Record<FollowUpIssue, string> = {
  overdue_task: '期限切れの ToDo あり',
  no_next_task: '次の ToDo が未設定',
  close_date_passed: '完了予定日を過ぎている',
}

/** 判定に使う ToDo の列（活動の行から必要な分だけ） */
export interface FollowUpTask {
  sobject: 'Task' | 'Event'
  what_opportunity_id: string | null
  is_closed: boolean
  /** 期日（YYYY-MM-DD）。無ければ null */
  activity_date: string | null
  subject: string
}

export interface FollowUpOpportunity {
  id: string
  stage_name: string
  is_closed: boolean
  /** 完了予定日（YYYY-MM-DD） */
  close_date: string
}

export interface FollowUpStage {
  api_name: string
  is_post_win: boolean
}

/** 日本の今日（YYYY-MM-DD）。toISOString は使わない（UTC に変換されて 1 日ずれる） */
export function todayJstYmd(now: Date = new Date()): string {
  return formatDateToLocalString(jstNow(now))
}

const isOpenTodo = (t: FollowUpTask) => t.sobject === 'Task' && !t.is_closed

/**
 * 1 つの商談の抜け漏れ。
 * - 完了した商談（受注・失注）は判定しない
 * - 受注後の手続き中は「期限切れの ToDo」だけ（次の ToDo や完了予定日は問わない）
 * - それ以外は「期限切れ」「次の ToDo が未設定」「完了予定日を過ぎている」
 *
 * @param todayYmd 日本の今日（YYYY-MM-DD）
 */
export function detectFollowUpIssues(
  input: { isClosed: boolean; isPostWin: boolean; closeDate: string | null; tasks: readonly FollowUpTask[] },
  todayYmd: string
): FollowUpIssue[] {
  if (input.isClosed) return []
  const open = input.tasks.filter(isOpenTodo)
  const issues: FollowUpIssue[] = []
  if (open.some((t) => t.activity_date != null && t.activity_date < todayYmd)) issues.push('overdue_task')
  if (input.isPostWin) return issues
  if (open.length === 0) issues.push('no_next_task')
  if (input.closeDate != null && input.closeDate < todayYmd) issues.push('close_date_passed')
  return issues
}

/**
 * 商談の全件に対する抜け漏れを、商談の id ごとにまとめる（1 回の走査で ToDo を商談ごとに振り分ける）。
 * フェーズが見つからない商談は、受注後の手続き中ではない扱い。
 */
export function followUpIssuesByOpportunity(
  opportunities: readonly FollowUpOpportunity[],
  activities: readonly FollowUpTask[],
  stages: readonly FollowUpStage[],
  now: Date = new Date()
): Map<string, FollowUpIssue[]> {
  const today = todayJstYmd(now)
  const postWin = new Set(stages.filter((s) => s.is_post_win).map((s) => s.api_name))
  const byOpportunity = new Map<string, FollowUpTask[]>()
  for (const a of activities) {
    if (a.sobject !== 'Task' || a.what_opportunity_id == null) continue
    const list = byOpportunity.get(a.what_opportunity_id)
    if (list) list.push(a)
    else byOpportunity.set(a.what_opportunity_id, [a])
  }
  const result = new Map<string, FollowUpIssue[]>()
  for (const o of opportunities) {
    result.set(
      o.id,
      detectFollowUpIssues(
        {
          isClosed: o.is_closed,
          isPostWin: postWin.has(o.stage_name),
          closeDate: o.close_date,
          tasks: byOpportunity.get(o.id) ?? [],
        },
        today
      )
    )
  }
  return result
}

/** 種類ごとの件数（タイル用） */
export function countFollowUps(issuesById: ReadonlyMap<string, readonly FollowUpIssue[]>): Record<FollowUpIssue, number> {
  const counts: Record<FollowUpIssue, number> = { overdue_task: 0, no_next_task: 0, close_date_passed: 0 }
  for (const issues of issuesById.values()) for (const i of issues) counts[i] += 1
  return counts
}

/** 未完了の ToDo のうち、期日がいちばん近いもの（期日なしは後ろ）。無ければ null */
export function nextOpenTodo<T extends FollowUpTask>(tasks: readonly T[]): T | null {
  let best: T | null = null
  for (const t of tasks) {
    if (!isOpenTodo(t)) continue
    if (best == null) {
      best = t
      continue
    }
    if (t.activity_date == null) continue
    if (best.activity_date == null || t.activity_date < best.activity_date) best = t
  }
  return best
}

/** リードの「未着手」とみなす日数（この日数がたったら注意）。Portal と同じ 3 日 */
export const UNTOUCHED_LEAD_DAYS = 3

/** リードの注意バッジの文言 */
export const LEAD_UNTOUCHED_LABEL = '未着手3日'

/** YYYY-MM-DD 同士の暦日の差（to - from）。時刻・実行環境の時差に左右されない */
function daysBetweenYmd(fromYmd: string, toYmd: string): number {
  const [fy, fm, fd] = fromYmd.split('-').map(Number)
  const [ty, tm, td] = toYmd.split('-').map(Number)
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000)
}

/**
 * リードが「未着手 3 日」か。状況が既定のまま（手を付けていない）で、作成から 3 日以上たったもの。
 * 日数は日本の日付で数える（作成日の翌日が 1 日目）。取引開始済みは対象外。
 *
 * @param defaultStatus 既定の状況（is_default）の api_name。読めていなければ null（判定しない）
 */
export function isLeadUntouched(
  lead: { status: string; is_converted: boolean; created_at: string },
  defaultStatus: string | null,
  now: Date = new Date()
): boolean {
  if (lead.is_converted || defaultStatus == null || lead.status !== defaultStatus) return false
  const created = new Date(lead.created_at)
  if (Number.isNaN(created.getTime())) return false
  return daysBetweenYmd(todayJstYmd(created), todayJstYmd(now)) >= UNTOUCHED_LEAD_DAYS
}
