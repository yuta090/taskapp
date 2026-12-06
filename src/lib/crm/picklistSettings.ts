/**
 * CRM の選択肢（商談のフェーズ・リードの状況・ToDo の状況）の設定の規則。
 * DB（rpc_crm_stage_* / rpc_crm_lead_status_* / rpc_crm_task_status_*）と同じ規則を、画面の入力検査・表示に使う。
 * 本体の検査は DB がする。ここは、送る前に分かりやすい言葉で知らせるためのもの。
 *
 * スマホアプリと共有する（React・Next.js・ブラウザに依存しない）。
 */

/** 設定できる選択肢の表（DB の crm_opportunity_stages / crm_lead_statuses / crm_task_statuses） */
export const PICKLIST_KINDS = ['stage', 'lead_status', 'task_status'] as const
export type PicklistKind = (typeof PICKLIST_KINDS)[number]

export const PICKLIST_KIND_LABELS: Record<PicklistKind, string> = {
  stage: '商談のフェーズ',
  lead_status: 'リードの状況',
  task_status: 'ToDo の状況',
}

/** 売上予測分類（DB の crm_opportunity_stages の check と同じ） */
export const FORECAST_CATEGORIES = ['Omitted', 'Pipeline', 'BestCase', 'Commit', 'Closed'] as const
export type ForecastCategory = (typeof FORECAST_CATEGORIES)[number]

/** 表示名・API 名の最大の長さ（DB の crm_picklist_text と同じ） */
export const PICKLIST_NAME_MAX = 80

function validateText(text: string, what: string): string | null {
  const length = text.trim().length
  return length >= 1 && length <= PICKLIST_NAME_MAX ? null : `${what}は 1〜${PICKLIST_NAME_MAX} 文字にしてください`
}

export function validatePicklistLabel(text: string): string | null {
  return validateText(text, '表示名')
}

export function validatePicklistApiName(text: string): string | null {
  return validateText(text, 'API 名')
}

export function validateProbability(value: number): string | null {
  return Number.isInteger(value) && value >= 0 && value <= 100 ? null : '確度は 0〜100 の整数にしてください'
}

const PICKLIST_PREFIX = 'picklist: '

/** DB（PostgREST）のエラーを、画面に出す文にする。分からなければ fallback。 */
export function picklistErrorMessage(error: unknown, fallback: string): string {
  if (error === null || typeof error !== 'object') return fallback
  const { code, message } = error as { code?: unknown; message?: unknown }
  const text = typeof message === 'string' ? message : ''
  if (code === '42501') return 'この操作の権限がありません'
  if (code === '55P03') return 'ほかの操作と重なりました。少し待ってからもう一度お試しください'
  if (code === '40001') {
    return text.startsWith(PICKLIST_PREFIX) ? text.slice(PICKLIST_PREFIX.length) : 'ほかの操作で並びが変わっています。読み込み直してからもう一度並べ替えてください'
  }
  if (code === '22023' || code === '23505') {
    if (text.startsWith(PICKLIST_PREFIX)) return text.slice(PICKLIST_PREFIX.length)
    if (code === '23505') return '同じ API 名が既にあります'
  }
  return fallback
}

/**
 * sort_order 順。同じ順位の行は、受け取った順を保つ（安定な並べ方）。元の配列は変えない。
 * 同じ順位の並びは DB 側（order by sort_order, api_name）の照合順序で決まるので、画面で api_name を比べ直さない
 */
export function sortPicklistRows<T extends { sort_order: number }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.sort_order - b.sort_order)
}

/** 押した時点で隣にいた行（partner）が、今の並びでも指の方向に隣り合っているときだけ、その 2 行を入れ替えた並びを返す。離れた・知らない id は null */
export function swapWithPartner(ids: readonly string[], id: string, partner: string, direction: 'up' | 'down'): string[] | null {
  const index = ids.indexOf(id)
  if (index < 0) return null
  const target = direction === 'up' ? index - 1 : index + 1
  if (target < 0 || target >= ids.length || ids[target] !== partner) return null
  const next = [...ids]
  ;[next[index], next[target]] = [next[target], next[index]]
  return next
}

/** id の並びの中で、id を 1 つ上げる・下げた並びを返す。端・知らない id は null（何もしない） */
export function moveId(ids: readonly string[], id: string, direction: 'up' | 'down'): string[] | null {
  const index = ids.indexOf(id)
  if (index < 0) return null
  const target = direction === 'up' ? index - 1 : index + 1
  if (target < 0 || target >= ids.length) return null
  const next = [...ids]
  ;[next[index], next[target]] = [next[target], next[index]]
  return next
}
