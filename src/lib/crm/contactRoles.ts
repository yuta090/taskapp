/**
 * 商談の責任者（SF の OpportunityContactRole）の役割。
 *
 * DB の role には SF の API 値（英語）を保存し、画面には日本語の表示名を出す。
 * DB は値を縛らない（SF の取り込みで別の値が来うる）ので、定数にない値はそのまま出す。
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 */

export const CONTACT_ROLES = [
  { value: 'Decision Maker', label: '決裁者' },
  { value: 'Economic Buyer', label: '予算決定者' },
  { value: 'Evaluator', label: '評価者' },
  { value: 'Executive Sponsor', label: '経営層の後援者' },
  { value: 'Influencer', label: '影響者' },
  { value: 'Technical Buyer', label: '技術面の決定者' },
  { value: 'Business User', label: '利用部門' },
  { value: 'Other', label: 'その他' },
] as const

const LABELS: ReadonlyMap<string, string> = new Map(CONTACT_ROLES.map((r) => [r.value as string, r.label]))

/** API 値から表示名を引く。定数にない値はそのまま、空・未設定は空文字 */
export function contactRoleLabel(role: string | null | undefined): string {
  if (role == null || role === '') return ''
  return LABELS.get(role) ?? role
}

/** 主を先頭に、あとは元の順（元の配列は変えない） */
export function sortContactRoles<T extends { is_primary: boolean }>(rows: readonly T[]): T[] {
  return [...rows.filter((r) => r.is_primary), ...rows.filter((r) => !r.is_primary)]
}
