/**
 * 活動（ToDo）の入力・並べ方まわりの純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 判定は状況の名前ではなく属性（is_default / is_closed）で行う（状況は space ごとに直せるため）。
 */
import { todayJstYmd } from '@/lib/crm/followUp'
import { localTimestamp } from '@/lib/crm/time'
import { formatDateToLocalString } from '@/lib/gantt/dateUtils'
import { jstNow } from '@/lib/datetime/jstNow'
import type { CrmActivity, CrmActivityUpdate, CrmTaskStatus } from '@/types/database'

type StatusLike = Pick<CrmTaskStatus, 'api_name' | 'sort_order' | 'is_default' | 'is_closed'>

/** 優先度の選択肢（高 / 中 / 低） */
export const ACTIVITY_PRIORITIES = ['高', '中', '低'] as const

/** 状況を並び順（sort_order）で返す。元の配列は変えない */
export function sortedStatuses<T extends Pick<CrmTaskStatus, 'sort_order'>>(statuses: readonly T[]): T[] {
  return [...statuses].sort((a, b) => a.sort_order - b.sort_order)
}

/** 新しい ToDo の既定の状況。is_default のもの。無ければ先頭の未完了。無ければ null */
export function defaultTodoStatusOf<T extends StatusLike>(statuses: readonly T[]): T | null {
  const sorted = sortedStatuses(statuses)
  return sorted.find((s) => s.is_default) ?? sorted.find((s) => !s.is_closed) ?? null
}

/** ワンクリックで完了にするときの状況。先頭の is_closed。無ければ null */
export function closedStatusOf<T extends StatusLike>(statuses: readonly T[]): T | null {
  return sortedStatuses(statuses).find((s) => s.is_closed) ?? null
}

export type TodoGroupId = 'overdue' | 'today' | 'later' | 'none'

/** 見出しの並び（期限切れが先頭） */
export const TODO_GROUPS: ReadonlyArray<{ id: TodoGroupId; label: string }> = [
  { id: 'overdue', label: '期限切れ' },
  { id: 'today', label: '今日' },
  { id: 'later', label: '今後' },
  { id: 'none', label: '期日なし' },
]

export interface TodoGroupRow {
  id: string
  /** 期日（YYYY-MM-DD）。無ければ null */
  activity_date: string | null
  is_closed: boolean
  created_at: string
  /** 完了した時刻。完了済みの並びに使う（渡さなくてもよい） */
  completed_at?: string | null
}

export interface TodoGroups<T> {
  overdue: T[]
  today: T[]
  later: T[]
  none: T[]
  /** 完了済み（活動日の新しいものから。sortDoneActivities）。数には入れず、出すかどうかは画面が決める */
  done: T[]
}

const byDateThenCreated = <T extends TodoGroupRow>(a: T, b: T): number => {
  if (a.activity_date !== b.activity_date) {
    if (a.activity_date == null) return 1
    if (b.activity_date == null) return -1
    return a.activity_date < b.activity_date ? -1 : 1
  }
  return a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0
}

export interface DoneActivityRow {
  activity_date: string | null
  completed_at?: string | null
  created_at: string
}

/** 時刻（ISO 文字列）の日本の日付（YYYY-MM-DD）。読めなければ空 */
function jstYmdOf(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : todayJstYmd(d)
}

/** 完了した活動の並べる日: 活動日 → 完了した日（日本時間）→ 作った日（日本時間） */
function doneSortDate(r: DoneActivityRow): string {
  return r.activity_date || (r.completed_at ? jstYmdOf(r.completed_at) : '') || jstYmdOf(r.created_at)
}

/**
 * 完了した活動を、活動日の新しい順（同じ日は作った新しい順）に並べる。
 * 活動日が無ければ完了した日、それも無ければ作った日で比べる。
 * 取り込んだ過去の活動が、取り込んだ時刻で先頭に並ばないようにするため。
 */
export function sortDoneActivities<T extends DoneActivityRow>(rows: readonly T[]): T[] {
  // 並べる日は 1 行 1 回だけ出す（比べるたびに日本時間へ直すと、件数が多いとき重い）
  const keyed = rows.map((row) => ({ row, key: doneSortDate(row) }))
  keyed.sort((a, b) => {
    if (a.key !== b.key) return a.key < b.key ? 1 : -1
    const ca = a.row.created_at
    const cb = b.row.created_at
    return ca < cb ? 1 : ca > cb ? -1 : 0
  })
  return keyed.map((k) => k.row)
}

/** 未完了の ToDo を、期日の近い順（期日なしは後ろ・同じ日は作った新しい順）に並べる */
export function sortOpenTodos<T extends TodoGroupRow>(rows: readonly T[]): T[] {
  return [...rows].sort(byDateThenCreated)
}

/**
 * ToDo を期日で 4 つ（期限切れ・今日・今後・期日なし）に分ける。完了済みは done に分ける。
 * 「今日」は日本の今日（実行環境が UTC でもずれない）。
 */
export function groupTodosByDue<T extends TodoGroupRow>(rows: readonly T[], now: Date = new Date()): TodoGroups<T> {
  const today = todayJstYmd(now)
  const groups: TodoGroups<T> = { overdue: [], today: [], later: [], none: [], done: [] }
  for (const r of rows) {
    if (r.is_closed) groups.done.push(r)
    else if (r.activity_date == null) groups.none.push(r)
    else if (r.activity_date < today) groups.overdue.push(r)
    else if (r.activity_date === today) groups.today.push(r)
    else groups.later.push(r)
  }
  groups.overdue.sort(byDateThenCreated)
  groups.today.sort(byDateThenCreated)
  groups.later.sort(byDateThenCreated)
  groups.none.sort(byDateThenCreated)
  groups.done = sortDoneActivities(groups.done)
  return groups
}

/** 期日の表示（MM/DD）。空は空 */
export function formatDueMonthDay(date: string | null | undefined): string {
  if (!date) return ''
  return date.slice(5).replace('-', '/')
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** 日本時間の「YYYY-MM-DDTHH:mm:ss」（時差なし）。読めなければ空。並べ替えの鍵に使う */
function jstDateTimeKey(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : jstKeyOf(d)
}

function jstKeyOf(d: Date): string {
  const j = jstNow(d)
  return `${formatDateToLocalString(j)}T${pad2(j.getHours())}:${pad2(j.getMinutes())}:${pad2(j.getSeconds())}`
}

/** 時刻（ミリ秒）を、日本時間の時差（+09:00）つきの文字列にする */
function msToJstIso(ms: number): string {
  return `${jstKeyOf(new Date(ms))}+09:00`
}

export interface TimelineRow {
  sobject: 'Task' | 'Event'
  is_closed: boolean
  /** ToDo の期日（YYYY-MM-DD） */
  activity_date: string | null
  /** 行動の開始 */
  start_at: string | null
  completed_at?: string | null
  created_at: string
}

export interface ActivityTimeline<T> {
  /** 今後の予定と期限切れ: 未完了の ToDo（期日の昇順・期日なしは最後）と、開始が今以降の行動 */
  upcoming: T[]
  /** 過去の活動: 完了した ToDo と、開始が過去の行動（新しい順） */
  past: T[]
}

const byCreatedDesc = (a: { created_at: string }, b: { created_at: string }): number =>
  a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0

/**
 * ToDo と行動を 1 つの時系列にして、「今後の予定と期限切れ」と「過去の活動」に分ける。
 * 日付は日本時間で比べる（実行環境が UTC でもずれない）。同じ日は、時刻の無い ToDo を行動より先（今後）／あと（過去）に置く。
 * 開始が「ちょうど今」の行動は今後。開始が読めない行動は過去の最後。
 */
export function splitActivityTimeline<T extends TimelineRow>(rows: readonly T[], now: Date = new Date()): ActivityTimeline<T> {
  const nowMs = now.getTime()
  const upcoming: Array<{ row: T; key: string }> = []
  const undated: T[] = []
  const past: Array<{ row: T; key: string }> = []
  for (const row of rows) {
    if (row.sobject === 'Event') {
      const startMs = row.start_at ? new Date(row.start_at).getTime() : Number.NaN
      const key = row.start_at ? jstDateTimeKey(row.start_at) : ''
      if (!Number.isNaN(startMs) && startMs >= nowMs) upcoming.push({ row, key })
      else past.push({ row, key })
    } else if (!row.is_closed) {
      if (row.activity_date == null) undated.push(row)
      else upcoming.push({ row, key: `${row.activity_date}T00:00:00` })
    } else {
      past.push({ row, key: `${doneSortDate({ ...row, completed_at: row.completed_at ?? null })}T00:00:00` })
    }
  }
  upcoming.sort((a, b) => (a.key !== b.key ? (a.key < b.key ? -1 : 1) : byCreatedDesc(a.row, b.row)))
  past.sort((a, b) => (a.key !== b.key ? (a.key < b.key ? 1 : -1) : byCreatedDesc(a.row, b.row)))
  undated.sort(byCreatedDesc)
  return { upcoming: [...upcoming.map((x) => x.row), ...undated], past: past.map((x) => x.row) }
}

/** 行動の開始の表示。「12/8 14:00」（日本時間）。終日は「12/8」。空・読めない値は空 */
export function formatEventStart(startAt: string | null | undefined, isAllDay: boolean): string {
  if (!startAt) return ''
  const d = new Date(startAt)
  if (Number.isNaN(d.getTime())) return ''
  const j = jstNow(d)
  const day = `${j.getMonth() + 1}/${j.getDate()}`
  return isAllDay ? day : `${day} ${pad2(j.getHours())}:${pad2(j.getMinutes())}`
}

/** DB の時刻を、入力欄（datetime-local は分まで・終日の date は日付だけ）の値にする（日本時間）。読めなければ空 */
export function toJstInputValue(iso: string | null | undefined, isAllDay: boolean): string {
  if (!iso) return ''
  const key = jstDateTimeKey(iso)
  if (key === '') return ''
  return isAllDay ? key.slice(0, 10) : key.slice(0, 16)
}

/** 入力欄の値（日本時間の datetime-local か date）を、時差（+09:00）つきの文字列にする。日付だけなら 0:00。読めなければ null */
export function fromJstInputValue(value: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?$/.exec(value)
  if (!m) return null
  const out = `${m[1]}T${m[2] ?? '00:00'}:00+09:00`
  return Number.isNaN(new Date(out).getTime()) ? null : out
}

/** 開始を動かしたとき、終了も同じ幅だけずらした値（終了が開始より前にならないように）。読めなければ終了のまま */
export function shiftEnd(oldStart: string, newStart: string, end: string): string {
  const a = new Date(oldStart).getTime()
  const b = new Date(newStart).getTime()
  const e = new Date(end).getTime()
  if (Number.isNaN(a) || Number.isNaN(b) || Number.isNaN(e)) return end
  return msToJstIso(e + (b - a))
}

/** 時刻に時間を足して、日本時間の時差（+09:00）つきの文字列にする。読めなければそのまま */
export function plusHours(iso: string, hours: number): string {
  const ms = new Date(iso).getTime()
  return Number.isNaN(ms) ? iso : msToJstIso(ms + hours * 3_600_000)
}

/** 新しい行動の既定の時間: 開始は次の正時、終了はその 1 時間後（端末の時刻。UTC に変換しない） */
export function defaultEventRange(now: Date = new Date()): { start_at: string; end_at: string } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1, 0, 0, 0)
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 2, 0, 0, 0)
  return { start_at: localTimestamp(start), end_at: localTimestamp(end) }
}

/**
 * 更新を手元の行へ当てるとき、DB のトリガーが決める値（完了・完了した時刻）を手元でも同じに作る。
 * 状況を変えない更新では触らない。完了のまま別の完了へ変えても、完了した時刻は残す（DB と同じ）。
 */
export function withDerivedActivity(
  row: CrmActivity,
  patch: CrmActivityUpdate,
  statuses: readonly Pick<CrmTaskStatus, 'api_name' | 'is_closed'>[],
  nowStamp: string
): CrmActivity {
  const next = { ...row, ...patch } as CrmActivity
  if (patch.status === undefined || next.sobject !== 'Task') return next
  const closed = statuses.find((s) => s.api_name === patch.status)?.is_closed ?? false
  next.is_closed = closed
  next.completed_at = closed ? (row.completed_at ?? nowStamp) : null
  return next
}

/**
 * 活動の取引先（派生列 account_id）を手元で作る。DB の crm_activity_account と同じ順:
 * 取引先 → 商談の取引先 → 責任者の取引先。商談が付いていれば商談の取引先だけを見る（空なら空。
 * 責任者の取引先へ戻すと、取引先を外した商談の ToDo が、責任者の取引先を消したときに巻き込まれて消える）。
 * 責任者の取引先は、取引先も商談も付いていないときだけ。見つからなければ null。
 */
export function activityAccountId(
  row: Pick<CrmActivity, 'what_account_id' | 'what_opportunity_id' | 'who_contact_id'>,
  opportunities: ReadonlyArray<{ id: string; account_id: string | null }>,
  contacts: ReadonlyArray<{ id: string; account_id: string | null }>
): string | null {
  if (row.what_account_id) return row.what_account_id
  if (row.what_opportunity_id) return opportunities.find((o) => o.id === row.what_opportunity_id)?.account_id ?? null
  if (row.who_contact_id) return contacts.find((c) => c.id === row.who_contact_id)?.account_id ?? null
  return null
}
