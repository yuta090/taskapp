/**
 * Salesforce から同期している取引先・責任者の書き換え・削除を、DB の読むだけのトリガー（zz_crm_sf_guard）が断ったときの文言。
 * DB は 42501 と「crm_sf_locked: ...」の英語のメッセージを返すので、画面ではこの日本語にする。
 * 設計: .claude/handoffs/crm/pr21b-apply-design.md の 4
 */
export const SF_LOCKED_TEXT = 'Salesforce から同期している行のため、この項目は変えられません。Salesforce で直してください（削除も Salesforce で行います）。'

export function sfLockedText(err: unknown): string | null {
  if (err === null || typeof err !== 'object') return null
  const { code, message } = err as { code?: unknown; message?: unknown }
  return code === '42501' && typeof message === 'string' && message.startsWith('crm_sf_locked') ? SF_LOCKED_TEXT : null
}
