/**
 * CRM の ToDo の通知（crm_todo_reminder / crm_todo_due）の見出し。
 *
 * 2 種類とも payload に title / message を持たず subject（ToDo の件名）だけを持つので、
 * 受信トレイ・プッシュ・まとめメールで同じ見出しをここから作る。他の種類は null。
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
