import { formatDateToLocalString } from '@/lib/gantt/dateUtils'
import { jstNow } from '@/lib/datetime/jstNow'

/**
 * 楽観的更新で行に入れる updated_at / archived_at 用の時刻文字列。
 * toISOString() は UTC に変換して日付がずれるので使わず、手元の日付に時差（+09:00 など）を付けて返す。
 * DB が返す本物の値で、あとから置き換わる。
 */
export function localTimestamp(now: Date = new Date()): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  const offsetMin = -now.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMin)
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`
  return `${formatDateToLocalString(now)}T${time}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/**
 * DB の時刻（ISO 文字列）を、日本時間の「MM/DD」にする（一覧の「更新」列用）。
 * 実行環境が UTC（本番・CI）でも日付がずれないよう jstNow を挟む。読めない値は空。
 */
export function formatMonthDayJst(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return formatDateToLocalString(jstNow(d)).slice(5).replace('-', '/')
}
