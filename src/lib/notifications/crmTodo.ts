/**
 * CRM の ToDo の通知（crm_todo_reminder / crm_todo_due）の見出し。
 *
 * 見出しは subject（ToDo の件名）から作り、受信トレイ・プッシュ・まとめメールで同じものを使う。他の種類は null。
 * payload.message にも件名が入る（古い版のアプリが本文に件名を出すため）が、見出しに件名があるので本文には使わない。
 * Web とスマホアプリの両方から読まれるので、React・Next・ブラウザ依存を足さない。
 */
export function crmTodoNotificationTitle(
  type: string,
  payload: { subject?: unknown } | null | undefined,
): string | null {
  const base =
    type === 'crm_todo_reminder' ? 'ToDo のアラーム' : type === 'crm_todo_due' ? '今日が期日の ToDo' : null
  if (!base) return null
  const subject = typeof payload?.subject === 'string' ? payload.subject.trim() : ''
  return subject ? `${base}: ${subject}` : base
}

/**
 * CRM の ToDo の通知の本文。見出しに件名が入っているので payload.message（件名）は使わず、
 * 期日があれば「期日: 2026/12/08」、なければ空。他の種類は null（呼び出し側が従来の本文を使う）。
 * 日付は文字列の置き換えで作る（Date や toISOString を通すと時差で 1 日ずれる）。
 */
export function crmTodoNotificationBody(
  type: string,
  payload: { activity_date?: unknown; subject?: unknown; message?: unknown } | null | undefined,
): string | null {
  if (type !== 'crm_todo_reminder' && type !== 'crm_todo_due') return null
  const date = payload?.activity_date
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return ''
  return `期日: ${date.replaceAll('-', '/')}`
}
