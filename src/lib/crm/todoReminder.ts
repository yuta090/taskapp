/**
 * ToDo のアラーム（is_reminder_set / reminder_at）の既定値まわりの純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 日付は日本時間で数える（jstNow を挟む。toISOString は使わない）。
 * 時刻は timestamptz へ送るので、時差（+09:00）つきの文字列にする。
 */
import { todayJstYmd } from '@/lib/crm/followUp'
import { formatDateToLocalString } from '@/lib/gantt/dateUtils'
import type { CrmActivityUpdate } from '@/types/database'

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/

/** アラームの既定の時刻: 期日の 9:00（日本時間）。期日が無い・読めなければ、日本の明日の 9:00 */
export function defaultReminderAt(activityDate: string | null | undefined, now: Date = new Date()): string {
  let ymd = activityDate && YMD.test(activityDate) ? activityDate : null
  if (ymd == null) {
    const [y, m, d] = todayJstYmd(now).split('-').map(Number)
    // ローカルの日付成分だけを足して書き戻す（絶対時刻は使わない）
    ymd = formatDateToLocalString(new Date(y, m - 1, d + 1))
  }
  return `${ymd}T09:00:00+09:00`
}

/** アラームをオン・オフしたときに保存する値。オフでは時刻も消す */
export function reminderPatch(on: boolean, activityDate: string | null | undefined, now: Date = new Date()): CrmActivityUpdate {
  return on
    ? { is_reminder_set: true, reminder_at: defaultReminderAt(activityDate, now) }
    : { is_reminder_set: false, reminder_at: null }
}
